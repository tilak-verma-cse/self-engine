import { execFile as execFileCb } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

export type LocalToolTier = 'read' | 'write' | 'exec';

export type LocalToolName =
  | 'list_files'
  | 'read_file'
  | 'search_files'
  | 'git_status'
  | 'git_diff'
  | 'write_file'
  | 'run_command'
  | 'git_commit';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected';

export interface ToolBridgeOptions {
  allowedRoots: string[];
  preApprovedTools?: string[];
}

export interface ApprovalRequest {
  id: string;
  tool: LocalToolName;
  tier: LocalToolTier;
  args: Record<string, unknown>;
  reason?: string;
  status: ApprovalStatus;
  createdAt: string;
  decidedAt?: string;
  note?: string;
  result?: unknown;
}

export interface ToolInvokeResult {
  status: 'executed' | 'pending_approval';
  tool: LocalToolName;
  tier: LocalToolTier;
  result?: unknown;
  approval?: ApprovalRequest;
}

const TOOL_TIERS: Record<LocalToolName, LocalToolTier> = {
  list_files: 'read',
  read_file: 'read',
  search_files: 'read',
  git_status: 'read',
  git_diff: 'read',
  write_file: 'write',
  run_command: 'exec',
  git_commit: 'write'
};

export const LOCAL_TOOL_NAMES = Object.keys(TOOL_TIERS) as LocalToolName[];

const IGNORED_DIRS = new Set(['.git', 'node_modules']);
const DEFAULT_MAX_READ_BYTES = 256 * 1024;
const DEFAULT_LIST_DEPTH = 3;
const DEFAULT_LIST_LIMIT = 200;
const DEFAULT_SEARCH_MAX_MATCHES = 50;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

function canonicalizePathWithAncestors(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  let current = resolved;
  const missingSegments: string[] = [];

  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    missingSegments.unshift(path.basename(current));
    current = parent;
  }

  const realExisting = realpathSync(current);
  return missingSegments.length > 0
    ? path.join(realExisting, ...missingSegments)
    : realExisting;
}

function isWithinRoot(targetPath: string, rootPath: string): boolean {
  if (targetPath === rootPath) return true;
  const prefix = rootPath.endsWith(path.sep) ? rootPath : `${rootPath}${path.sep}`;
  return targetPath.startsWith(prefix);
}

function readStringArg(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

function readNumberArg(args: Record<string, unknown>, key: string, fallback: number): number {
  const value = args[key];
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return fallback;
}

function isKnownTool(tool: string): tool is LocalToolName {
  return Object.prototype.hasOwnProperty.call(TOOL_TIERS, tool);
}

export class ToolBridge {
  private readonly allowedRoots: string[];
  private readonly preApprovedTools: Set<string>;
  private readonly approvals = new Map<string, ApprovalRequest>();

  constructor(options: ToolBridgeOptions) {
    if (!options.allowedRoots || options.allowedRoots.length === 0) {
      throw new Error('ToolBridge requires at least one allowedRoot');
    }

    const normalized = new Set<string>();
    for (const root of options.allowedRoots) {
      if (typeof root !== 'string' || root.trim().length === 0) {
        throw new Error('ToolBridge allowedRoots entries must be non-empty strings');
      }
      normalized.add(canonicalizePathWithAncestors(root));
    }

    this.allowedRoots = Array.from(normalized);
    this.preApprovedTools = new Set(options.preApprovedTools ?? []);
  }

  getAllowedRoots(): string[] {
    return [...this.allowedRoots];
  }

  getToolTier(tool: string): LocalToolTier {
    if (!isKnownTool(tool)) {
      throw new Error(`Unknown local tool: "${tool}"`);
    }
    return TOOL_TIERS[tool];
  }

  resolveAllowedPath(targetPath: string, baseDir?: string): string {
    if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
      throw new Error('Path argument must be a non-empty string');
    }
    if (targetPath.includes('\0')) {
      throw new Error('Path argument contains null byte');
    }

    const candidate = baseDir && !path.isAbsolute(targetPath)
      ? path.resolve(baseDir, targetPath)
      : path.resolve(targetPath);
    const canonical = canonicalizePathWithAncestors(candidate);

    for (const root of this.allowedRoots) {
      if (isWithinRoot(canonical, root)) {
        return canonical;
      }
    }

    throw new Error(
      `Path "${targetPath}" resolves to "${canonical}", which is outside allowedRoots: ${this.allowedRoots.join(', ')}`
    );
  }

  private validateToolPaths(tool: LocalToolName, args: Record<string, unknown>): void {
    switch (tool) {
      case 'list_files':
      case 'search_files': {
        const dir = readStringArg(args, 'path', 'dir');
        if (!dir) throw new Error(`${tool} requires a "path" (or "dir") string argument`);
        this.resolveAllowedPath(dir);
        return;
      }
      case 'read_file': {
        const filePath = readStringArg(args, 'path');
        if (!filePath) throw new Error('read_file requires a "path" string argument');
        this.resolveAllowedPath(filePath);
        return;
      }
      case 'git_status': {
        const cwd = readStringArg(args, 'cwd', 'repoDir', 'path');
        if (!cwd) throw new Error('git_status requires a "cwd" (or "repoDir") string argument');
        this.resolveAllowedPath(cwd);
        return;
      }
      case 'git_diff': {
        const cwd = readStringArg(args, 'cwd', 'repoDir');
        if (!cwd) throw new Error('git_diff requires a "cwd" (or "repoDir") string argument');
        const resolvedCwd = this.resolveAllowedPath(cwd);
        const filePath = readStringArg(args, 'path', 'filePath');
        if (filePath) {
          this.resolveAllowedPath(filePath, resolvedCwd);
        }
        return;
      }
      case 'write_file': {
        const filePath = readStringArg(args, 'path');
        if (!filePath) throw new Error('write_file requires a "path" string argument');
        if (typeof args.content !== 'string') {
          throw new Error('write_file requires a "content" string argument');
        }
        this.resolveAllowedPath(filePath);
        return;
      }
      case 'run_command': {
        const cwd = readStringArg(args, 'cwd');
        if (!cwd) throw new Error('run_command requires a "cwd" string argument');
        const command = readStringArg(args, 'command');
        if (!command) throw new Error('run_command requires a "command" string argument');
        this.resolveAllowedPath(cwd);
        return;
      }
      case 'git_commit': {
        const cwd = readStringArg(args, 'cwd', 'repoDir');
        if (!cwd) throw new Error('git_commit requires a "cwd" (or "repoDir") string argument');
        const message = readStringArg(args, 'message');
        if (!message) throw new Error('git_commit requires a "message" string argument');
        const resolvedCwd = this.resolveAllowedPath(cwd);
        if (Array.isArray(args.paths)) {
          for (const p of args.paths) {
            if (typeof p !== 'string' || p.length === 0) {
              throw new Error('git_commit "paths" entries must be non-empty strings');
            }
            this.resolveAllowedPath(p, resolvedCwd);
          }
        }
        return;
      }
    }
  }

  async invoke(
    tool: string,
    args: Record<string, unknown> = {},
    reason?: string
  ): Promise<ToolInvokeResult> {
    if (!isKnownTool(tool)) {
      throw new Error(`Unknown local tool: "${tool}"`);
    }

    const tier = TOOL_TIERS[tool];
    this.validateToolPaths(tool, args);

    if (tier === 'read' || this.preApprovedTools.has(tool)) {
      const result = await this.executeTool(tool, args);
      return { status: 'executed', tool, tier, result };
    }

    const approval: ApprovalRequest = {
      id: randomUUID(),
      tool,
      tier,
      args: structuredClone(args),
      ...(reason !== undefined ? { reason } : {}),
      status: 'pending',
      createdAt: new Date().toISOString()
    };
    this.approvals.set(approval.id, approval);

    return {
      status: 'pending_approval',
      tool,
      tier,
      approval: structuredClone(approval)
    };
  }

  listApprovals(status?: ApprovalStatus): ApprovalRequest[] {
    const items = Array.from(this.approvals.values());
    const filtered = status ? items.filter((item) => item.status === status) : items;
    return filtered.map((item) => structuredClone(item));
  }

  async approve(id: string): Promise<ApprovalRequest> {
    const approval = this.approvals.get(id);
    if (!approval) {
      throw new Error(`Approval request not found: "${id}"`);
    }
    if (approval.status !== 'pending') {
      throw new Error(`Approval request "${id}" is already ${approval.status}`);
    }

    const result = await this.executeTool(approval.tool, approval.args);
    approval.status = 'approved';
    approval.decidedAt = new Date().toISOString();
    approval.result = result;
    return structuredClone(approval);
  }

  reject(id: string, note?: string): ApprovalRequest {
    const approval = this.approvals.get(id);
    if (!approval) {
      throw new Error(`Approval request not found: "${id}"`);
    }
    if (approval.status !== 'pending') {
      throw new Error(`Approval request "${id}" is already ${approval.status}`);
    }

    approval.status = 'rejected';
    approval.decidedAt = new Date().toISOString();
    if (note !== undefined) {
      approval.note = note;
    }
    return structuredClone(approval);
  }

  private async executeTool(
    tool: LocalToolName,
    args: Record<string, unknown>
  ): Promise<unknown> {
    this.validateToolPaths(tool, args);

    switch (tool) {
      case 'list_files':
        return this.execListFiles(args);
      case 'read_file':
        return this.execReadFile(args);
      case 'search_files':
        return this.execSearchFiles(args);
      case 'git_status':
        return this.execGitStatus(args);
      case 'git_diff':
        return this.execGitDiff(args);
      case 'write_file':
        return this.execWriteFile(args);
      case 'run_command':
        return this.execRunCommand(args);
      case 'git_commit':
        return this.execGitCommit(args);
    }
  }

  private execListFiles(args: Record<string, unknown>) {
    const rootDir = this.resolveAllowedPath(readStringArg(args, 'path', 'dir')!);
    const maxDepth = readNumberArg(args, 'depth', DEFAULT_LIST_DEPTH);
    const limit = readNumberArg(args, 'limit', DEFAULT_LIST_LIMIT);

    const entries: Array<{ path: string; type: 'file' | 'dir' | 'symlink' }> = [];
    let truncated = false;

    const walk = (dir: string, currentDepth: number) => {
      if (entries.length >= limit) {
        truncated = true;
        return;
      }

      const dirents = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      );

      for (const dirent of dirents) {
        if (entries.length >= limit) {
          truncated = true;
          return;
        }
        if (IGNORED_DIRS.has(dirent.name)) {
          continue;
        }

        const fullPath = path.join(dir, dirent.name);
        const relPath = path.relative(rootDir, fullPath);

        if (dirent.isSymbolicLink()) {
          entries.push({ path: relPath, type: 'symlink' });
          continue;
        }

        if (dirent.isDirectory()) {
          entries.push({ path: relPath, type: 'dir' });
          if (currentDepth < maxDepth) {
            walk(fullPath, currentDepth + 1);
          }
        } else if (dirent.isFile()) {
          entries.push({ path: relPath, type: 'file' });
        }
      }
    };

    walk(rootDir, 1);
    return { root: rootDir, entries, truncated };
  }

  private execReadFile(args: Record<string, unknown>) {
    const filePath = this.resolveAllowedPath(readStringArg(args, 'path')!);
    const maxBytes = readNumberArg(args, 'maxBytes', DEFAULT_MAX_READ_BYTES);
    const stat = statSync(filePath);
    if (!stat.isFile()) {
      throw new Error(`Path "${filePath}" is not a regular file`);
    }

    const buffer = readFileSync(filePath);
    const truncated = buffer.length > maxBytes;
    const slice = truncated ? buffer.subarray(0, maxBytes) : buffer;

    return {
      path: filePath,
      size: stat.size,
      truncated,
      content: slice.toString('utf8')
    };
  }

  private execSearchFiles(args: Record<string, unknown>) {
    const rootDir = this.resolveAllowedPath(readStringArg(args, 'path', 'dir')!);
    const query = readStringArg(args, 'query');
    if (!query) {
      throw new Error('search_files requires a "query" string argument');
    }
    const maxMatches = readNumberArg(args, 'maxMatches', DEFAULT_SEARCH_MAX_MATCHES);

    const matches: Array<{ path: string; line: number; column: number; text: string }> = [];
    let truncated = false;

    const walk = (dir: string) => {
      if (matches.length >= maxMatches) {
        truncated = true;
        return;
      }

      const dirents = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      );

      for (const dirent of dirents) {
        if (matches.length >= maxMatches) {
          truncated = true;
          return;
        }
        if (IGNORED_DIRS.has(dirent.name) || dirent.isSymbolicLink()) {
          continue;
        }

        const fullPath = path.join(dir, dirent.name);
        if (dirent.isDirectory()) {
          walk(fullPath);
          continue;
        }
        if (!dirent.isFile()) {
          continue;
        }

        const stat = statSync(fullPath);
        if (stat.size > MAX_SEARCH_FILE_BYTES) {
          continue;
        }

        const content = readFileSync(fullPath);
        if (content.includes(0)) {
          continue;
        }

        const text = content.toString('utf8');
        const lines = text.split(/\r?\n/);
        const relPath = path.relative(rootDir, fullPath);

        for (let i = 0; i < lines.length; i++) {
          const col = lines[i].indexOf(query);
          if (col !== -1) {
            matches.push({
              path: relPath,
              line: i + 1,
              column: col + 1,
              text: lines[i].slice(0, 300)
            });
            if (matches.length >= maxMatches) {
              truncated = true;
              return;
            }
          }
        }
      }
    };

    walk(rootDir);
    return { root: rootDir, query, matches, truncated };
  }

  private async execGitStatus(args: Record<string, unknown>) {
    const cwd = this.resolveAllowedPath(readStringArg(args, 'cwd', 'repoDir', 'path')!);
    const { stdout } = await execFile('git', ['-C', cwd, 'status', '--short', '--branch']);
    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const clean = lines.every((l) => l.startsWith('##'));
    return { cwd, output: stdout.trimEnd(), clean };
  }

  private async execGitDiff(args: Record<string, unknown>) {
    const cwd = this.resolveAllowedPath(readStringArg(args, 'cwd', 'repoDir')!);
    const filePath = readStringArg(args, 'path', 'filePath');
    const gitArgs = ['-C', cwd, 'diff'];
    let resolvedFilePath: string | null = null;

    if (filePath) {
      resolvedFilePath = this.resolveAllowedPath(filePath, cwd);
      gitArgs.push('--', path.relative(cwd, resolvedFilePath));
    }

    const { stdout } = await execFile('git', gitArgs);
    return { cwd, path: resolvedFilePath, diff: stdout };
  }

  private execWriteFile(args: Record<string, unknown>) {
    const filePath = this.resolveAllowedPath(readStringArg(args, 'path')!);
    const content = args.content as string;
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, content, 'utf8');
    return { path: filePath, bytesWritten: Buffer.byteLength(content, 'utf8') };
  }

  private async execRunCommand(args: Record<string, unknown>) {
    const cwd = this.resolveAllowedPath(readStringArg(args, 'cwd')!);
    const command = readStringArg(args, 'command')!;
    const cmdArgs = Array.isArray(args.args)
      ? args.args.map((a) => String(a))
      : undefined;
    const timeoutMs = readNumberArg(args, 'timeoutMs', DEFAULT_COMMAND_TIMEOUT_MS);

    try {
      const result = cmdArgs
        ? await execFile(command, cmdArgs, { cwd, timeout: timeoutMs })
        : await execFile('/bin/sh', ['-c', command], { cwd, timeout: timeoutMs });
      return {
        cwd,
        command,
        args: cmdArgs ?? null,
        exitCode: 0,
        stdout: result.stdout,
        stderr: result.stderr
      };
    } catch (err) {
      const execErr = err as { code?: number | string; stdout?: string; stderr?: string };
      return {
        cwd,
        command,
        args: cmdArgs ?? null,
        exitCode: typeof execErr.code === 'number' ? execErr.code : 1,
        stdout: execErr.stdout ?? '',
        stderr: execErr.stderr ?? (err instanceof Error ? err.message : String(err))
      };
    }
  }

  private async execGitCommit(args: Record<string, unknown>) {
    const cwd = this.resolveAllowedPath(readStringArg(args, 'cwd', 'repoDir')!);
    const message = readStringArg(args, 'message')!;

    if (Array.isArray(args.paths) && args.paths.length > 0) {
      const relPaths = args.paths.map((p) => {
        const resolved = this.resolveAllowedPath(String(p), cwd);
        return path.relative(cwd, resolved);
      });
      await execFile('git', ['-C', cwd, 'add', '--', ...relPaths]);
    } else {
      await execFile('git', ['-C', cwd, 'add', '-A']);
    }

    const { stdout, stderr } = await execFile('git', [
      '-C',
      cwd,
      '-c',
      'user.name=Self Engine',
      '-c',
      'user.email=self-engine@local',
      'commit',
      '-m',
      message
    ]);

    return { cwd, message, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() };
  }
}
