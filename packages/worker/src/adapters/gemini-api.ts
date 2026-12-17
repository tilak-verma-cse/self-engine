import { GoogleGenAI } from '@google/genai';
import { RateLimitError, type AdapterContext, type WorkerAdapter } from './types.js';

export interface GeminiApiAdapterOptions {
  apiKey?: string;
  model?: string;
}

function parseRetryDelaySeconds(err: unknown, message: string): number {
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (typeof rec.retryAfterSec === 'number' && rec.retryAfterSec > 0) {
      return rec.retryAfterSec;
    }
    if (typeof rec.retryDelay === 'string') {
      const m = /^(\d+(?:\.\d+)?)s?$/i.exec(rec.retryDelay.trim());
      if (m) return Math.ceil(Number(m[1]));
    }
  }
  const msgMatch = /retry(?:ing)?(?:\s+in|\s+after)?[:\s]+(\d+(?:\.\d+)?)\s*s/i.exec(message);
  if (msgMatch) {
    return Math.ceil(Number(msgMatch[1]));
  }
  return 30;
}

function isRateLimitErrorLike(err: unknown): { is429: boolean; message: string } {
  const message = err instanceof Error ? err.message : String(err);
  let status: number | undefined;
  let code: unknown;

  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (typeof rec.status === 'number') status = rec.status;
    if (typeof rec.statusCode === 'number') status = rec.statusCode;
    code = rec.code;
  }

  const is429 =
    status === 429 ||
    code === 429 ||
    code === 'RESOURCE_EXHAUSTED' ||
    /\b429\b/.test(message) ||
    /RESOURCE_EXHAUSTED/i.test(message) ||
    /rate[_\s-]*limit/i.test(message) ||
    /quota\s+exceeded/i.test(message);

  return { is429, message };
}

export class GeminiApiAdapter implements WorkerAdapter {
  readonly name = 'gemini-api';
  private readonly apiKey?: string;
  private readonly defaultModel: string;

  constructor(options: GeminiApiAdapterOptions = {}) {
    this.apiKey = options.apiKey;
    this.defaultModel = options.model ?? process.env.GEMINI_MODEL ?? 'gemini-2.5-flash';
  }

  async generate(prompt: string, ctx?: AdapterContext): Promise<string> {
    if (ctx?.signal?.aborted) {
      throw new Error('Request aborted');
    }

    const apiKey = this.apiKey ?? process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error('GEMINI_API_KEY is required for GeminiApiAdapter');
    }

    const model =
      ctx?.worker.model && ctx.worker.model !== 'default' ? ctx.worker.model : this.defaultModel;

    const ai = new GoogleGenAI({ apiKey });

    let abortListener: (() => void) | undefined;
    try {
      const requestPromise = ai.models.generateContent({
        model,
        contents: prompt
      });

      const response = ctx?.signal
        ? await new Promise<Awaited<typeof requestPromise>>((resolve, reject) => {
            abortListener = () => reject(new Error('Request aborted'));
            ctx.signal!.addEventListener('abort', abortListener, { once: true });
            requestPromise.then(resolve, reject);
          })
        : await requestPromise;

      const text = response.text?.trim();
      if (!text) {
        throw new Error('Gemini API returned an empty response');
      }
      return text;
    } catch (err) {
      if (err instanceof RateLimitError) {
        throw err;
      }
      const { is429, message } = isRateLimitErrorLike(err);
      if (is429) {
        throw new RateLimitError(parseRetryDelaySeconds(err, message), message);
      }
      throw err instanceof Error ? err : new Error(message);
    } finally {
      if (abortListener && ctx?.signal) {
        ctx.signal.removeEventListener('abort', abortListener);
      }
    }
  }
}
