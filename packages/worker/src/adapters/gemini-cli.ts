import { spawn } from 'node:child_process';
import { RateLimitError, type AdapterContext, type WorkerAdapter } from './types.js';

export interface GeminiCliAdapterOptions {
  bin?: string;
  model?: string;
  timeoutMs?: number;
  extraArgs?: string[];
}

function detectRateLimit(output: string): number | null {
  if (
    /\b429\b/.test(output) ||
    /RESOURCE_EXHAUSTED/i.test(output) ||
    /rate[_\s-]*limit/i.test(output) ||
    /too many requests/i.test(output)
  ) {
    const match = /retry[-_\s]*after[:\s]+(\d+(?:\.\d+)?)/i.exec(output);
    return match ? Math.ceil(Number(match[1])) : 30;
  }
  return null;
}

export class GeminiCliAdapter implements WorkerAdapter {
  readonly name = 'gemini-cli';
  private readonly bin: string;
  private readonly defaultModel?: string;
  private readonly timeoutMs: number;
  private readonly extraArgs: string[];

  constructor(options: GeminiCliAdapterOptions = {}) {
    this.bin = options.bin ?? process.env.GEMINI_CLI_BIN ?? 'gemini';
    this.defaultModel = options.model;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.extraArgs = options.extraArgs ?? [];
  }

  async generate(prompt: string, ctx?: AdapterContext): Promise<string> {
    if (ctx?.signal?.aborted) {
      throw new Error('Request aborted');
    }

    const model =
      this.defaultModel ??
      (ctx?.worker.model && ctx.worker.model !== 'default' ? ctx.worker.model : undefined);

    const args = [...this.extraArgs];
    if (model) {
      args.push('-m', model);
    }

    return new Promise<string>((resolve, reject) => {
      const child = spawn(this.bin, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: process.env
      });

      let stdout = '';
      let stderr = '';
      let settled = false;

      const cleanup = (): void => {
        clearTimeout(timer);
        if (abortListener && ctx?.signal) {
          ctx.signal.removeEventListener('abort', abortListener);
        }
      };

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill('SIGTERM');
          cleanup();
          reject(new Error(`gemini-cli timed out after ${this.timeoutMs}ms`));
        }
      }, this.timeoutMs);

      let abortListener: (() => void) | undefined;
      if (ctx?.signal) {
        abortListener = () => {
          if (!settled) {
            settled = true;
            child.kill('SIGTERM');
            cleanup();
            reject(new Error('Request aborted'));
          }
        };
        ctx.signal.addEventListener('abort', abortListener, { once: true });
      }

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });

      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error(`Failed to spawn ${this.bin}: ${err.message}`));
        }
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();

        const combined = `${stderr}\n${stdout}`.trim();
        if (code !== 0) {
          const retryAfter = detectRateLimit(combined);
          if (retryAfter !== null) {
            reject(new RateLimitError(retryAfter, combined || `gemini-cli rate limited (exit ${code})`));
            return;
          }
          reject(new Error(`gemini-cli exited with code ${code}: ${combined || 'no output'}`));
          return;
        }

        const result = stdout.trim();
        if (!result) {
          const retryAfter = detectRateLimit(stderr);
          if (retryAfter !== null) {
            reject(new RateLimitError(retryAfter, stderr.trim()));
            return;
          }
          reject(new Error('gemini-cli produced empty stdout'));
          return;
        }

        resolve(result);
      });

      child.stdin.on('error', () => {
        // Ignore EPIPE if process exited early
      });
      child.stdin.write(prompt);
      child.stdin.end();
    });
  }
}
