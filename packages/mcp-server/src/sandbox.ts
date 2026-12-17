import { execFile as execFileCb } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

export const DEFAULT_VERIFICATION_TIMEOUT_MS = 60_000;
export const DEFAULT_PODMAN_IMAGE = 'node:22-alpine';

export interface RunVerificationCommandOptions {
  cwd: string;
  command: string;
  args?: string[];
  timeoutMs?: number;
  usePodman?: boolean;
  image?: string;
}

export interface RunVerificationCommandResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  runtime: 'podman' | 'local';
  durationMs: number;
}

interface ExecResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  spawnErrorCode?: string;
}

async function execFileSafe(
  file: string,
  args: string[],
  cwd: string,
  timeoutMs: number
): Promise<ExecResult> {
  try {
    const res = await execFile(file, args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024
    });
    return {
      ok: true,
      exitCode: 0,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? ''
    };
  } catch (err) {
    const e = err as Error & {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      killed?: boolean;
    };
    const exitCode = typeof e.code === 'number' ? e.code : 1;
    const spawnErrorCode = typeof e.code === 'string' ? e.code : undefined;
    const stderr =
      typeof e.stderr === 'string' && e.stderr.length > 0
        ? e.stderr
        : e.killed
          ? `Command timed out after ${timeoutMs}ms`
          : e.message;
    return {
      ok: false,
      exitCode,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr,
      spawnErrorCode
    };
  }
}

async function isPodmanAvailable(): Promise<boolean> {
  try {
    await execFile('podman', ['--version'], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

function isPodmanInfraFailure(res: ExecResult): boolean {
  if (res.spawnErrorCode === 'ENOENT') return true;
  // Podman uses 125 when `podman run` itself fails (e.g. image pull/offline, mount, runtime setup).
  if (res.exitCode === 125) return true;
  const lower = res.stderr.toLowerCase();
  return (
    lower.includes('initializing source') ||
    lower.includes('pinging container registry') ||
    lower.includes('unable to copy from source') ||
    lower.includes('error: short-name') ||
    lower.includes('error: creating buildah') ||
    lower.includes('cannot connect to podman')
  );
}

/**
 * Safely executes a verification command via `execFile` (no shell interpolation, strict timeout).
 * When `usePodman` is true, attempts rootless `podman run --rm --network=none` and falls back
 * cleanly to local execution if Podman is unavailable or cannot pull/run in an offline environment.
 */
export async function runVerificationCommand(
  options: RunVerificationCommandOptions
): Promise<RunVerificationCommandResult> {
  if (!options.cwd || !options.cwd.trim()) {
    throw new Error('Verification cwd must be a non-empty path.');
  }
  if (!options.command || !options.command.trim() || options.command.includes('\0')) {
    throw new Error('Verification command must be a non-empty string without NUL bytes.');
  }
  const args = options.args ?? [];
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      throw new Error('Verification args must be strings without NUL bytes.');
    }
  }

  const resolvedCwd = path.resolve(options.cwd);
  const timeoutMs =
    options.timeoutMs !== undefined && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_VERIFICATION_TIMEOUT_MS;
  const image = options.image?.trim() || DEFAULT_PODMAN_IMAGE;

  if (options.usePodman) {
    const podmanStart = Date.now();
    if (await isPodmanAvailable()) {
      const podmanArgs = [
        'run',
        '--rm',
        '--network=none',
        '-v',
        `${resolvedCwd}:/workspace:Z`,
        '-w',
        '/workspace',
        image,
        options.command,
        ...args
      ];
      const podmanRes = await execFileSafe('podman', podmanArgs, resolvedCwd, timeoutMs);
      if (podmanRes.ok || !isPodmanInfraFailure(podmanRes)) {
        return {
          ok: podmanRes.ok,
          exitCode: podmanRes.exitCode,
          stdout: podmanRes.stdout,
          stderr: podmanRes.stderr,
          runtime: 'podman',
          durationMs: Date.now() - podmanStart
        };
      }
    }
  }

  const localStart = Date.now();
  const localRes = await execFileSafe(options.command, args, resolvedCwd, timeoutMs);
  return {
    ok: localRes.ok,
    exitCode: localRes.exitCode,
    stdout: localRes.stdout,
    stderr: localRes.stderr,
    runtime: 'local',
    durationMs: Date.now() - localStart
  };
}
