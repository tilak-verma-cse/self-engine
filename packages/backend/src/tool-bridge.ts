import { execFile as execFileCb } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

export type ScopedToolTier = 'read' | 'write' | 'exec';

export type ScopedToolName =
  | 'list_files'
  | 'read_file'
  | 'search_files'
  | 'git_status'
  | 'git_diff'
  | 'write_file'
  | 'run_command'
  | 'git_commit';

export type ScopedApprovalStatus = 'pending' | 'approved' | 'rejected';

export interface ScopedToolBridgeOptions {
  allowedRoots: string[];
  preApprovedTools?: string[];
  db?: DatabaseSyncType | null;
}

export interface ScopedApprovalRequest {
  id: string;
  tool: ScopedToolName;
  tier: ScopedToolTier;
  args: Record<string, unknown>;
  reason?: string;
  status: ScopedApprovalStatus;
  createdAt: string;
  decidedAt?: string;
  note?: string;
  result?: unknown;
}

export interface ScopedToolInvokeResult {
  status: 'executed' | 'pending_approval';
  tool: ScopedToolName;
  tier: ScopedToolTier;
  result?: unknown;
  approval?: ScopedApprovalRequest;
}

const TOOL_TIERS: Record<ScopedToolName, ScopedToolTier> = {
  list_files: 'read',
  read_file: 'read',
  search_files: 'read',
  git_status: 'read',
  git_diff: 'read',
  write_file: 'write',
  run_command: 'exec',
  git_commit: 'write'
};

export const SCOPED_TOOL_NAMES = Object.keys(TOOL_TIERS) as ScopedToolName[];

const IGNORED_DIRS = new Set(['.git', 'node_modules']);
const DEFAULT_MAX_READ_BYTES = 256 * 1024;
const DEFAULT_LIST_DEPTH = 3;
const DEFAULT_LIST_LIMIT = 200;
const DEFAULT_SEARCH_MAX_MATCHES = 50;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

interface SqlRow {
  [key: string]: unknown;
}

function canonicalizePathWithAncestors(inputPath: string, depth = 0): string {
  if (depth > 40) {
    throw new Error(`Too many levels of symbolic links resolving "${inputPath}"`);
  }

  const resolved = path.resolve(inputPath);
  const parsed = path.parse(resolved);
  const rest = resolved.slice(parsed.root.length);
  const segments = rest.split(path.sep).filter(Boolean);

  let current = parsed.root;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const candidate = path.join(current, seg);

    let st;
    try {
      st = lstatSync(candidate);
    } catch {
      return path.join(current, ...segments.slice(i));
    }

    if (st.isSymbolicLink()) {
      const linkTarget = readlinkSync(candidate);
      const targetAbs = path.resolve(current, linkTarget);
      const remaining = segments.slice(i + 1);
      const nextTarget =
        remaining.length > 0 ? path.join(targetAbs, ...remaining) : targetAbs;
      return canonicalizePathWithAncestors(nextTarget, depth + 1);
    }

    current = realpathSync(candidate);
  }

  return current;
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

function isKnownTool(tool: string): tool is ScopedToolName {
  return Object.prototype.hasOwnProperty.call(TOOL_TIERS, tool);
}

export class ScopedToolBridge {
  private readonly allowedRoots: string[];
  private readonly preApprovedTools: Set<string>;
  private readonly db: DatabaseSyncType | null;
  private readonly approvals = new Map<string, ScopedApprovalRequest>();
  private readonly approvalLocks = new Map<string, Promise<unknown>>();
  private readonly inFlightApprovals = new Set<string>();

  constructor(options: ScopedToolBridgeOptions) {
    if (!options.allowedRoots || options.allowedRoots.length === 0) {
      throw new Error('ScopedToolBridge requires at least one allowedRoot');
    }

    const normalized = new Set<string>();
    for (const root of options.allowedRoots) {
      if (typeof root !== 'string' || root.trim().length === 0) {
        throw new Error('ScopedToolBridge allowedRoots entries must be non-empty strings');
      }
      normalized.add(canonicalizePathWithAncestors(root));
    }

    this.allowedRoots = Array.from(normalized);
    this.preApprovedTools = new Set(options.preApprovedTools ?? []);
    this.db = options.db ?? null;

    if (this.db) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS one_mind_tool_approvals (
          id TEXT PRIMARY KEY,
          tool TEXT NOT NULL,
          tier TEXT NOT NULL,
          args TEXT NOT NULL,
          reason TEXT NULL,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          decided_at TEXT NULL,
          note TEXT NULL,
          result TEXT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_one_mind_tool_approvals_status
          ON one_mind_tool_approvals(status, created_at);
      `);
    }
  }

  getAllowedRoots(): string[] {
    return [...this.allowedRoots];
  }

  getToolTier(tool: string): ScopedToolTier {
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

    const candidate =
      baseDir && !path.isAbsolute(targetPath)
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

  private mapRow(row: SqlRow): ScopedApprovalRequest {
    const req: ScopedApprovalRequest = {
      id: String(row.id),
      tool: String(row.tool) as ScopedToolName,
      tier: String(row.tier) as ScopedToolTier,
      args: JSON.parse(String(row.args)) as Record<string, unknown>,
      status: String(row.status) as ScopedApprovalStatus,
      createdAt: String(row.created_at)
    };
    if (row.reason !== null && row.reason !== undefined) {
      req.reason = String(row.reason);
    }
    if (row.decided_at !== null && row.decided_at !== undefined) {
      req.decidedAt = String(row.decided_at);
    }
    if (row.note !== null && row.note !== undefined) {
      req.note = String(row.note);
    }
    if (row.result !== null && row.result !== undefined) {
      req.result = JSON.parse(String(row.result)) as unknown;
    }
    return req;
  }

  private saveApproval(req: ScopedApprovalRequest): void {
    if (this.db) {
      this.db
        .prepare(
          `INSERT INTO one_mind_tool_approvals (
            id, tool, tier, args, reason, status, created_at, decided_at, note, result
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            status = excluded.status,
            decided_at = excluded.decided_at,
            note = excluded.note,
            result = excluded.result`
        )
        .run(
          req.id,
          req.tool,
          req.tier,
          JSON.stringify(req.args),
          req.reason ?? null,
          req.status,
          req.createdAt,
          req.decidedAt ?? null,
          req.note ?? null,
          req.result !== undefined ? JSON.stringify(req.result) : null
        );
      return;
    }
    this.approvals.set(req.id, structuredClone(req));
  }

  getApproval(id: string): ScopedApprovalRequest | null {
    if (this.db) {
      const row = this.db
        .prepare('SELECT * FROM one_mind_tool_approvals WHERE id = ?')
        .get(id) as SqlRow | undefined;
      return row ? this.mapRow(row) : null;
    }
    const found = this.approvals.get(id);
    return found ? structuredClone(found) : null;
  }

  listApprovals(status?: ScopedApprovalStatus): ScopedApprovalRequest[] {
    if (this.db) {
      const rows = (
        status
          ? this.db
              .prepare(
                'SELECT * FROM one_mind_tool_approvals WHERE status = ? ORDER BY created_at ASC'
              )
              .all(status)
          : this.db
              .prepare('SELECT * FROM one_mind_tool_approvals ORDER BY created_at ASC')
              .all()
      ) as SqlRow[];
      return rows.map((r) => this.mapRow(r));
    }

    const items = Array.from(this.approvals.values());
    const filtered = status ? items.filter((item) => item.status === status) : items;
    return filtered.map((item) => structuredClone(item));
  }

  private validateToolPaths(tool: ScopedToolName, args: Record<string, unknown>): void {
    switch (tool) {
      case 'list_files':
      case 'search_files': {
        const dir = readStringArg(args, 'path', 'dir') ?? this.allowedRoots[0];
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
        const cwd = readStringArg(args, 'cwd', 'repoDir', 'path') ?? this.allowedRoots[0];
        this.resolveAllowedPath(cwd);
        return;
      }
      case 'git_diff': {
        const cwd = readStringArg(args, 'cwd', 'repoDir') ?? this.allowedRoots[0];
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
        const cwd = readStringArg(args, 'cwd') ?? this.allowedRoots[0];
        const command = readStringArg(args, 'command');
        if (!command) throw new Error('run_command requires a "command" string argument');
        this.resolveAllowedPath(cwd);
        return;
      }
      case 'git_commit': {
        const cwd = readStringArg(args, 'cwd', 'repoDir') ?? this.allowedRoots[0];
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
  ): Promise<ScopedToolInvokeResult> {
    if (!isKnownTool(tool)) {
      throw new Error(`Unknown local tool: "${tool}"`);
    }

    const tier = TOOL_TIERS[tool];
    this.validateToolPaths(tool, args);

    if (tier === 'read' || this.preApprovedTools.has(tool)) {
      const result = await this.executeTool(tool, args);
      return { status: 'executed', tool, tier, result };
    }

    const approval: ScopedApprovalRequest = {
      id: randomUUID(),
      tool,
      tier,
      args: structuredClone(args),
      ...(reason !== undefined ? { reason } : {}),
      status: 'pending',
      createdAt: new Date().toISOString()
    };
    this.saveApproval(approval);

    return {
      status: 'pending_approval',
      tool,
      tier,
      approval: structuredClone(approval)
    };
  }

  private async withApprovalLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.approvalLocks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.approvalLocks.set(id, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.approvalLocks.get(id) === tail) {
        this.approvalLocks.delete(id);
      }
    }
  }

  upsertPendingApproval(input: {
    id: string;
    tool: string;
    tier?: ScopedToolTier;
    args?: Record<string, unknown>;
    reason?: string;
    createdAt?: string;
  }): ScopedApprovalRequest {
    if (!isKnownTool(input.tool)) {
      throw new Error(`Unknown local tool: "${input.tool}"`);
    }
    const args = structuredClone(input.args ?? {});
    this.validateToolPaths(input.tool, args);

    const existing = this.getApproval(input.id);
    if (existing) {
      return existing;
    }

    const req: ScopedApprovalRequest = {
      id: input.id,
      tool: input.tool,
      tier: input.tier ?? TOOL_TIERS[input.tool],
      args,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      status: 'pending',
      createdAt: input.createdAt ?? new Date().toISOString()
    };
    this.saveApproval(req);
    return structuredClone(req);
  }

  async approve(id: string, note?: string): Promise<ScopedApprovalRequest> {
    return this.withApprovalLock(id, async () => {
      const approval = this.getApproval(id);
      if (!approval) {
        throw new Error(`Approval request not found: "${id}"`);
      }
      if (approval.status !== 'pending') {
        throw new Error(`Approval request "${id}" is already ${approval.status}`);
      }

      this.inFlightApprovals.add(id);
      try {
        const result = await this.executeTool(approval.tool, approval.args);
        approval.status = 'approved';
        approval.decidedAt = new Date().toISOString();
        approval.result = result;
        if (note !== undefined) {
          approval.note = note;
        }
        this.saveApproval(approval);
        return structuredClone(approval);
      } finally {
        this.inFlightApprovals.delete(id);
      }
    });
  }

  reject(id: string, note?: string): ScopedApprovalRequest {
    if (this.inFlightApprovals.has(id)) {
      throw new Error(`Approval request "${id}" is already being approved`);
    }
    const approval = this.getApproval(id);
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
    this.saveApproval(approval);
    return structuredClone(approval);
  }

  async executeApprovedTool(
    tool: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    if (!isKnownTool(tool)) {
      throw new Error(`Unknown local tool: "${tool}"`);
    }
    return this.executeTool(tool, args);
  }

  private async executeTool(
    tool: ScopedToolName,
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
    const rootDir = this.resolveAllowedPath(
      readStringArg(args, 'path', 'dir') ?? this.allowedRoots[0]
    );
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
    const MAX_ALLOWED_READ_BYTES = 10 * 1024 * 1024;
    const requestedMax = readNumberArg(args, 'maxBytes', DEFAULT_MAX_READ_BYTES);
    const maxBytes = Math.min(Math.max(requestedMax, 0), MAX_ALLOWED_READ_BYTES);
    const fd = openSync(filePath, 'r');
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) {
        throw new Error(`Path "${filePath}" is not a regular file`);
      }

      const truncated = stat.size > maxBytes;
      const readLen = Math.min(stat.size, maxBytes);
      const slice = Buffer.alloc(readLen);
      let offset = 0;
      while (offset < readLen) {
        const n = readSync(fd, slice, offset, readLen - offset, offset);
        if (n === 0) break;
        offset += n;
      }

      return {
        path: filePath,
        size: stat.size,
        truncated,
        content: slice.subarray(0, offset).toString('utf8')
      };
    } finally {
      closeSync(fd);
    }
  }

  private execSearchFiles(args: Record<string, unknown>) {
    const rootDir = this.resolveAllowedPath(
      readStringArg(args, 'path', 'dir') ?? this.allowedRoots[0]
    );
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
    const cwd = this.resolveAllowedPath(
      readStringArg(args, 'cwd', 'repoDir', 'path') ?? this.allowedRoots[0]
    );
    const { stdout } = await execFile('git', ['-C', cwd, 'status', '--short', '--branch']);
    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const clean = lines.every((l) => l.startsWith('##'));
    return { cwd, output: stdout.trimEnd(), clean };
  }

  private async execGitDiff(args: Record<string, unknown>) {
    const cwd = this.resolveAllowedPath(
      readStringArg(args, 'cwd', 'repoDir') ?? this.allowedRoots[0]
    );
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
    const cwd = this.resolveAllowedPath(readStringArg(args, 'cwd') ?? this.allowedRoots[0]);
    const command = readStringArg(args, 'command')!;
    const cmdArgs = Array.isArray(args.args)
      ? args.args.map((a) => String(a))
      : undefined;
    const rawTimeout = readNumberArg(args, 'timeoutMs', DEFAULT_COMMAND_TIMEOUT_MS);
    const timeoutMs = rawTimeout > 0 ? rawTimeout : DEFAULT_COMMAND_TIMEOUT_MS;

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
    const cwd = this.resolveAllowedPath(
      readStringArg(args, 'cwd', 'repoDir') ?? this.allowedRoots[0]
    );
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
