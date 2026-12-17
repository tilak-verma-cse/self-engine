import type { ContextBundle, TaskRecord, WorkerProfile } from '@self-engine/protocol';

export class RateLimitError extends Error {
  readonly retryAfterSec: number;

  constructor(retryAfterSec = 30, message = 'Rate limit exceeded') {
    super(message);
    this.name = 'RateLimitError';
    this.retryAfterSec =
      typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? retryAfterSec
        : 30;
  }
}

export interface AdapterContext {
  task: TaskRecord;
  bundle: ContextBundle;
  worker: WorkerProfile;
  signal?: AbortSignal;
}

export interface WorkerAdapter {
  readonly name: string;
  generate(prompt: string, ctx: AdapterContext): Promise<string>;
}
