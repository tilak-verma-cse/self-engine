import type { AdapterContext, WorkerAdapter } from './types.js';

export interface WebRelayAdapterOptions {
  hubUrl?: string;
  token?: string;
  pollIntervalMs?: number;
  timeoutMs?: number;
}

interface PendingRelayWaiter {
  resolve: (rawText: string) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

export class WebRelayAdapter implements WorkerAdapter {
  readonly name = 'web-relay';
  private hubUrl?: string;
  private token?: string;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly waiters = new Map<string, PendingRelayWaiter>();
  private readonly earlyResponses = new Map<string, string>();

  constructor(options: WebRelayAdapterOptions = {}) {
    this.hubUrl = options.hubUrl?.replace(/\/+$/, '');
    this.token = options.token;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.timeoutMs = options.timeoutMs ?? 600_000;
  }

  setHubConfig(config: { hubUrl?: string; token?: string }): void {
    if (config.hubUrl !== undefined) {
      this.hubUrl = config.hubUrl.replace(/\/+$/, '');
    }
    if (config.token !== undefined) {
      this.token = config.token;
    }
  }

  deliverRelayResponse(taskId: string, rawText: string): void {
    const waiter = this.waiters.get(taskId);
    if (waiter) {
      this.waiters.delete(taskId);
      waiter.cleanup();
      waiter.resolve(rawText);
      return;
    }
    // Bound early responses map to prevent unbounded retention
    if (this.earlyResponses.size >= 100) {
      const oldestKey = this.earlyResponses.keys().next().value;
      if (oldestKey !== undefined) {
        this.earlyResponses.delete(oldestKey);
      }
    }
    this.earlyResponses.set(taskId, rawText);
  }

  async generate(_prompt: string, ctx: AdapterContext): Promise<string> {
    const taskId = ctx.task.id;

    if (ctx.signal?.aborted) {
      throw new Error('WebRelay wait aborted');
    }

    const early = this.earlyResponses.get(taskId);
    if (early !== undefined) {
      this.earlyResponses.delete(taskId);
      return early;
    }

    return new Promise<string>((resolve, reject) => {
      let settled = false;
      let pollTimer: ReturnType<typeof setInterval> | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let abortListener: (() => void) | undefined;

      const cleanup = (): void => {
        if (pollTimer) clearInterval(pollTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (abortListener && ctx.signal) {
          ctx.signal.removeEventListener('abort', abortListener);
        }
        this.waiters.delete(taskId);
      };

      const finishResolve = (rawText: string): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(rawText);
      };

      const finishReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      this.waiters.set(taskId, {
        resolve: finishResolve,
        reject: finishReject,
        cleanup
      });

      timeoutTimer = setTimeout(() => {
        finishReject(new Error(`WebRelay timed out waiting for response to task ${taskId}`));
      }, this.timeoutMs);

      if (ctx.signal) {
        abortListener = () => finishReject(new Error('WebRelay wait aborted'));
        ctx.signal.addEventListener('abort', abortListener, { once: true });
      }

      if (this.hubUrl) {
        let polling = false;
        const pollOnce = async (): Promise<void> => {
          if (settled || polling || !this.hubUrl) return;
          polling = true;
          try {
            const headers: Record<string, string> = {};
            if (this.token) {
              headers['Authorization'] = `Bearer ${this.token}`;
            }
            const res = await fetch(
              `${this.hubUrl}/api/relay/result/${encodeURIComponent(taskId)}`,
              { headers, signal: ctx.signal }
            );
            if (!res.ok) return;
            const data = (await res.json()) as { ready?: boolean; rawText?: string };
            if (data.ready && typeof data.rawText === 'string' && data.rawText.length > 0) {
              finishResolve(data.rawText);
            }
          } catch {
            // Ignore transient poll errors; WS or next poll will succeed
          } finally {
            polling = false;
          }
        };

        pollTimer = setInterval(() => {
          void pollOnce();
        }, this.pollIntervalMs);
      }
    });
  }
}
