import { execFile as execFileCb, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { matchesGlob, normalizeRepoPath, validatePatchPaths } from '@self-engine/protocol';

const execFile = promisify(execFileCb);

export const TASK_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

export interface CreateWorktreeResult {
  worktreePath: string;
  branch: string;
}

export interface ApplyPatchResult {
  applied: true;
  touchedPaths: string[];
  diffStat: string;
}

export interface VerifyWorktreeResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface StrictDiffValidationResult {
  ok: boolean;
  touchedPaths: string[];
  violations: string[];
  errors: string[];
}

export function validateTaskId(taskId: string): string {
  if (!TASK_ID_REGEX.test(taskId)) {
    throw new Error(
      `Invalid taskId "${taskId}". Must match ${TASK_ID_REGEX.source} (alphanumeric, "_" or "-", length 1..64).`
    );
  }
  return taskId;
}

function validateBaseRef(baseRef: string): string {
  if (!baseRef || /[\s\0]/.test(baseRef) || baseRef.startsWith('-')) {
    throw new Error(`Invalid git baseRef "${baseRef}".`);
  }
  return baseRef;
}

export function isSensitiveRepoPath(normPath: string): boolean {
  return normPath
    .split('/')
    .some((seg) => seg === '.git' || seg === '.env' || seg.startsWith('.env.'));
}

function unquoteGitCString(input: string, startIdx: number): { value: string; nextIdx: number } {
  if (input[startIdx] !== '"') {
    throw new Error('Expected opening quote for git C-escaped path.');
  }
  const bytes: number[] = [];
  let i = startIdx + 1;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '"') {
      return {
        value: Buffer.from(bytes).toString('utf8'),
        nextIdx: i + 1
      };
    }
    if (ch === '\\') {
      i += 1;
      if (i >= input.length) {
        throw new Error('Unterminated escape sequence in quoted git path.');
      }
      const esc = input[i];
      if (esc >= '0' && esc <= '7') {
        const oct = input.slice(i, i + 3);
        if (!/^[0-7]{3}$/.test(oct)) {
          throw new Error(`Invalid octal escape in quoted git path: \\${oct}`);
        }
        bytes.push(parseInt(oct, 8));
        i += 3;
        continue;
      }
      const simpleMap: Record<string, number> = {
        '\\': 0x5c,
        '"': 0x22,
        a: 0x07,
        b: 0x08,
        t: 0x09,
        n: 0x0a,
        v: 0x0b,
        f: 0x0c,
        r: 0x0d
      };
      if (esc in simpleMap) {
        bytes.push(simpleMap[esc]);
        i += 1;
        continue;
      }
      for (const b of Buffer.from(esc, 'utf8')) {
        bytes.push(b);
      }
      i += 1;
      continue;
    }
    for (const b of Buffer.from(ch, 'utf8')) {
      bytes.push(b);
    }
    i += 1;
  }
  throw new Error('Unterminated quoted git path.');
}

function stripOptionalGitPrefix(rawPath: string, side: 'a' | 'b' | 'either'): string {
  if (rawPath === '/dev/null') return rawPath;
  if ((side === 'a' || side === 'either') && rawPath.startsWith('a/')) {
    return rawPath.slice(2);
  }
  if ((side === 'b' || side === 'either') && rawPath.startsWith('b/')) {
    return rawPath.slice(2);
  }
  return rawPath;
}

function parseHeaderSinglePath(rest: string, side: 'a' | 'b' | 'none'): string | null {
  const trimmedStart = rest.trimStart();
  if (!trimmedStart) return null;
  let parsed: string;
  if (trimmedStart.startsWith('"')) {
    parsed = unquoteGitCString(trimmedStart, 0).value;
  } else {
    // Strip optional unified-diff tab timestamp (e.g. "a/foo.ts\t2026-01-01...")
    const tabIdx = trimmedStart.indexOf('\t');
    parsed = (tabIdx >= 0 ? trimmedStart.slice(0, tabIdx) : trimmedStart).trim();
  }
  if (!parsed || parsed === '/dev/null') return null;
  return side === 'none' ? parsed : stripOptionalGitPrefix(parsed, side);
}

function parseDiffGitLine(rest: string): string[] {
  const trimmed = rest.trim();
  if (!trimmed) return [];

  // Case 1: First token is quoted ("...")
  if (trimmed.startsWith('"')) {
    const first = unquoteGitCString(trimmed, 0);
    const afterFirst = trimmed.slice(first.nextIdx).trimStart();
    let secondVal: string;
    if (afterFirst.startsWith('"')) {
      secondVal = unquoteGitCString(afterFirst, 0).value;
    } else {
      secondVal = afterFirst.trim();
    }
    const out: string[] = [];
    const p1 = stripOptionalGitPrefix(first.value, 'a');
    const p2 = stripOptionalGitPrefix(secondVal, 'b');
    if (p1 && p1 !== '/dev/null') out.push(p1);
    if (p2 && p2 !== '/dev/null') out.push(p2);
    return out;
  }

  // Case 2: Second token is quoted (unquoted first token + "...")
  const quoteIdx = trimmed.indexOf(' "');
  if (quoteIdx !== -1) {
    const firstRaw = trimmed.slice(0, quoteIdx).trim();
    const second = unquoteGitCString(trimmed, quoteIdx + 1).value;
    const out: string[] = [];
    const p1 = stripOptionalGitPrefix(firstRaw, 'a');
    const p2 = stripOptionalGitPrefix(second, 'b');
    if (p1 && p1 !== '/dev/null') out.push(p1);
    if (p2 && p2 !== '/dev/null') out.push(p2);
    return out;
  }

  // Case 3: Unquoted `a/... b/...`
  const abMatch = /^a\/(.+?)\s+b\/(.+)$/.exec(trimmed);
  if (abMatch) {
    return [abMatch[1], abMatch[2]].filter((p) => p && p !== '/dev/null');
  }

  // Case 4: Unquoted without standard a/ b/ prefix
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const p1 = stripOptionalGitPrefix(parts[0], 'a');
    const p2 = stripOptionalGitPrefix(parts.slice(1).join(' '), 'b');
    return [p1, p2].filter((p) => p && p !== '/dev/null');
  }
  return [stripOptionalGitPrefix(trimmed, 'either')].filter((p) => p && p !== '/dev/null');
}

function checkRepoPathAllowed(
  rawPath: string,
  allowedPaths: string[]
): { ok: true; norm: string } | { ok: false; label: string } {
  const norm = normalizeRepoPath(rawPath);
  if (!norm) {
    return { ok: false, label: rawPath };
  }
  if (isSensitiveRepoPath(norm)) {
    return { ok: false, label: norm };
  }
  if (allowedPaths.length > 0 && !allowedPaths.some((pat) => matchesGlob(norm, pat))) {
    return { ok: false, label: norm };
  }
  return { ok: true, norm };
}

export function validateUnifiedDiffStrict(
  unifiedDiff: string,
  allowedPaths: string[]
): StrictDiffValidationResult {
  const lines = unifiedDiff.split(/\r?\n/);
  const rawPaths: string[] = [];
  const errors: string[] = [];

  let oldRemaining = 0;
  let newRemaining = 0;

  for (const line of lines) {
    // `diff --git` always begins a new file section
    if (line.startsWith('diff --git ')) {
      oldRemaining = 0;
      newRemaining = 0;
      try {
        rawPaths.push(...parseDiffGitLine(line.slice('diff --git '.length)));
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
      continue;
    }

    if (oldRemaining > 0 || newRemaining > 0) {
      if (line.startsWith(' ')) {
        oldRemaining = Math.max(0, oldRemaining - 1);
        newRemaining = Math.max(0, newRemaining - 1);
        continue;
      }
      if (line.startsWith('-')) {
        oldRemaining = Math.max(0, oldRemaining - 1);
        continue;
      }
      if (line.startsWith('+')) {
        newRemaining = Math.max(0, newRemaining - 1);
        continue;
      }
      if (line.startsWith('\\')) {
        continue;
      }
      // Fall through if hunk ended early / unexpected header
      oldRemaining = 0;
      newRemaining = 0;
    }

    const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunkMatch) {
      oldRemaining = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      newRemaining = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      continue;
    }

    if (
      /^(?:new file mode|deleted file mode|old mode|new mode)\s+120000(?:\s|$)/.test(line) ||
      /^index\s+[0-9a-fA-F]+\.\.[0-9a-fA-F]+\s+120000(?:\s|$)/.test(line)
    ) {
      errors.push(`Symlink file mode (120000) is forbidden: "${line.trim()}"`);
      continue;
    }

    try {
      if (line.startsWith('--- ')) {
        const p = parseHeaderSinglePath(line.slice('--- '.length), 'a');
        if (p) rawPaths.push(p);
      } else if (line.startsWith('+++ ')) {
        const p = parseHeaderSinglePath(line.slice('+++ '.length), 'b');
        if (p) rawPaths.push(p);
      } else if (line.startsWith('rename from ')) {
        const p = parseHeaderSinglePath(line.slice('rename from '.length), 'none');
        if (p) rawPaths.push(p);
      } else if (line.startsWith('rename to ')) {
        const p = parseHeaderSinglePath(line.slice('rename to '.length), 'none');
        if (p) rawPaths.push(p);
      } else if (line.startsWith('copy from ')) {
        const p = parseHeaderSinglePath(line.slice('copy from '.length), 'none');
        if (p) rawPaths.push(p);
      } else if (line.startsWith('copy to ')) {
        const p = parseHeaderSinglePath(line.slice('copy to '.length), 'none');
        if (p) rawPaths.push(p);
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  const touchedSet = new Set<string>();
  const violationSet = new Set<string>();

  for (const raw of rawPaths) {
    const check = checkRepoPathAllowed(raw, allowedPaths);
    if (!check.ok) {
      violationSet.add(check.label);
    } else {
      touchedSet.add(check.norm);
    }
  }

  // Also invoke @self-engine/protocol's validatePatchPaths as an extra layer
  const protocolCheck = validatePatchPaths(unifiedDiff, allowedPaths);
  for (const v of protocolCheck.violations) {
    violationSet.add(v);
  }
  for (const tp of protocolCheck.touchedPaths) {
    const check = checkRepoPathAllowed(tp, allowedPaths);
    if (!check.ok) {
      violationSet.add(check.label);
    } else {
      touchedSet.add(check.norm);
    }
  }

  const touchedPaths = Array.from(touchedSet);
  const violations = Array.from(violationSet);

  if (touchedPaths.length === 0 && violations.length === 0 && errors.length === 0) {
    errors.push('No valid file paths found in unified diff.');
  }

  return {
    ok: errors.length === 0 && violations.length === 0 && touchedPaths.length > 0,
    touchedPaths,
    violations,
    errors
  };
}

function expandGitSummaryRename(expr: string): [string, string] | null {
  const braceMatch = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(expr);
  if (braceMatch) {
    const prefix = braceMatch[1];
    const oldMid = braceMatch[2];
    const newMid = braceMatch[3];
    const suffix = braceMatch[4];
    const oldPath = `${prefix}${oldMid}${suffix}`.replace(/\/+/g, '/');
    const newPath = `${prefix}${newMid}${suffix}`.replace(/\/+/g, '/');
    return [oldPath, newPath];
  }
  const simpleMatch = /^(.*?) => (.*)$/.exec(expr);
  if (simpleMatch) {
    return [simpleMatch[1], simpleMatch[2]];
  }
  return null;
}

function parseGitNumstatZPaths(numstatStdout: string): string[] {
  const tokens = numstatStdout.split('\0');
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    const match = /^(?:\d+|-)\t(?:\d+|-)\t(.*)$/.exec(tok);
    if (!match) continue;
    if (match[1].length > 0) {
      paths.push(match[1]);
    } else {
      // Git -z rename format: "<add>\t<del>\t\0<old>\0<new>\0"
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      if (oldPath) paths.push(oldPath);
      if (newPath) paths.push(newPath);
      i += 2;
    }
  }
  return paths;
}

async function execGit(args: string[]): Promise<{ stdout: string; stderr: string }> {
  try {
    const res = await execFile('git', args, { maxBuffer: 10 * 1024 * 1024 });
    return {
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? ''
    };
  } catch (err) {
    const error = err as Error & { stderr?: string; stdout?: string };
    const detail = error.stderr?.trim() || error.stdout?.trim() || error.message;
    throw new Error(`git ${args.join(' ')} failed: ${detail}`);
  }
}

export class WorktreeManager {
  readonly repoRoot: string;

  constructor(repoRoot: string) {
    this.repoRoot = path.resolve(repoRoot);
  }

  getWorktreePath(taskId: string): string {
    const validId = validateTaskId(taskId);
    return path.join(this.repoRoot, '.self-engine', 'worktrees', validId);
  }

  getBranchName(taskId: string): string {
    const validId = validateTaskId(taskId);
    return `self-engine/${validId}`;
  }

  async createWorktree(taskId: string, baseRef = 'HEAD'): Promise<CreateWorktreeResult> {
    const validId = validateTaskId(taskId);
    const validRef = validateBaseRef(baseRef);
    const worktreesParent = path.join(this.repoRoot, '.self-engine', 'worktrees');
    await mkdir(worktreesParent, { recursive: true });

    const worktreePath = path.join(worktreesParent, validId);
    const branch = `self-engine/${validId}`;

    await execGit(['-C', this.repoRoot, 'worktree', 'add', '-b', branch, worktreePath, validRef]);
    return { worktreePath, branch };
  }

  async applyPatch(
    worktreePath: string,
    unifiedDiff: string,
    allowedPaths: string[]
  ): Promise<ApplyPatchResult> {
    const preCheck = validateUnifiedDiffStrict(unifiedDiff, allowedPaths);
    if (!preCheck.ok) {
      const reasons: string[] = [];
      if (preCheck.errors.length > 0) reasons.push(preCheck.errors.join('; '));
      if (preCheck.violations.length > 0) {
        reasons.push(`path violations: ${preCheck.violations.join(', ')}`);
      }
      throw new Error(`Patch rejected before touching git; ${reasons.join('; ')}`);
    }

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'self-engine-patch-'));
    const patchFile = path.join(tmpDir, 'patch.diff');
    const normalizedDiff = unifiedDiff.endsWith('\n') ? unifiedDiff : `${unifiedDiff}\n`;

    try {
      await writeFile(patchFile, normalizedDiff, { encoding: 'utf8', mode: 0o600 });
      await execGit(['-C', worktreePath, 'apply', '--check', patchFile]);

      // Final guardrail using git's own diff parser (--numstat -z & --summary) before applying
      const [numstatRes, summaryRes] = await Promise.all([
        execGit(['-C', worktreePath, 'apply', '--numstat', '-z', patchFile]),
        execGit(['-C', worktreePath, 'apply', '--summary', patchFile])
      ]);

      if (/\bmode\s+120000\b/.test(summaryRes.stdout) || /=>\s*120000\b/.test(summaryRes.stdout)) {
        throw new Error('Patch rejected by git summary guardrail: symlink mode 120000 is forbidden.');
      }

      const gitPaths = new Set<string>(parseGitNumstatZPaths(numstatRes.stdout));
      for (const summaryLine of summaryRes.stdout.split(/\r?\n/)) {
        const renameMatch = /^\s*(?:rename|copy)\s+(.+?)\s+\(\d+%\)\s*$/.exec(summaryLine);
        if (renameMatch) {
          const expanded = expandGitSummaryRename(renameMatch[1]);
          if (expanded) {
            gitPaths.add(expanded[0]);
            gitPaths.add(expanded[1]);
          }
        }
      }

      const gitViolations: string[] = [];
      for (const gp of gitPaths) {
        const check = checkRepoPathAllowed(gp, allowedPaths);
        if (!check.ok) {
          gitViolations.push(check.label);
        }
      }
      if (gitViolations.length > 0) {
        throw new Error(
          `Patch rejected by git parser guardrail; disallowed paths: ${gitViolations.join(', ')}`
        );
      }

      await execGit(['-C', worktreePath, 'apply', patchFile]);

      const statRes = await execGit(['-C', worktreePath, 'diff', '--stat']);
      let diffStat = statRes.stdout.trim();
      if (!diffStat) {
        const statusRes = await execGit(['-C', worktreePath, 'status', '--short']);
        diffStat = statusRes.stdout.trim();
      }

      return {
        applied: true,
        touchedPaths: preCheck.touchedPaths,
        diffStat
      };
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }

  async verifyWorktree(worktreePath: string, command: string): Promise<VerifyWorktreeResult> {
    return new Promise<VerifyWorktreeResult>((resolve, reject) => {
      const child = spawn('sh', ['-c', command], {
        cwd: worktreePath,
        stdio: ['ignore', 'pipe', 'pipe']
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

      child.on('error', (err) => {
        reject(err);
      });

      child.on('close', (code) => {
        resolve({
          exitCode: code ?? 1,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8')
        });
      });
    });
  }

  async inspectDiff(worktreePath: string): Promise<string> {
    const [statusRes, diffRes] = await Promise.all([
      execGit(['-C', worktreePath, 'status', '--short']),
      execGit(['-C', worktreePath, 'diff'])
    ]);

    const parts: string[] = [];
    const status = statusRes.stdout.trimEnd();
    const diff = diffRes.stdout.trimEnd();
    if (status) {
      parts.push(`=== STATUS ===\n${status}`);
    }
    if (diff) {
      parts.push(`=== DIFF ===\n${diff}`);
    }
    return parts.join('\n\n');
  }

  async removeWorktree(taskId: string): Promise<void> {
    const validId = validateTaskId(taskId);
    const worktreePath = path.join(this.repoRoot, '.self-engine', 'worktrees', validId);
    const branch = `self-engine/${validId}`;

    try {
      await execGit(['-C', this.repoRoot, 'worktree', 'remove', '--force', worktreePath]);
    } catch {
      // Ignore missing worktree directory / registration
    }

    try {
      await execGit(['-C', this.repoRoot, 'branch', '-D', branch]);
    } catch {
      // Ignore missing branch
    }
  }
}
