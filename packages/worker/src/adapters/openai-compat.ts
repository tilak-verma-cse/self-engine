import { RateLimitError, type AdapterContext, type WorkerAdapter } from './types.js';

export interface OpenAICompatAdapterOptions {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  temperature?: number;
  headers?: Record<string, string>;
}

function parseRetryAfterHeader(headerValue: string | null): number {
  if (!headerValue) return 30;
  const trimmed = headerValue.trim();
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum) && asNum > 0) {
    return asNum;
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const diffSec = Math.ceil((parsedDate - Date.now()) / 1000);
    return diffSec > 0 ? diffSec : 1;
  }
  return 30;
}

export class OpenAICompatAdapter implements WorkerAdapter {
  readonly name = 'openai-compat';
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly defaultModel: string;
  private readonly timeoutMs: number;
  private readonly temperature: number;
  private readonly extraHeaders: Record<string, string>;

  constructor(options: OpenAICompatAdapterOptions = {}) {
    this.baseUrl = (options.baseUrl ?? process.env.OPENAI_BASE_URL ?? 'http://127.0.0.1:11434/v1').replace(
      /\/+$/,
      ''
    );
    this.apiKey = options.apiKey ?? process.env.OPENAI_API_KEY ?? 'ollama';
    this.defaultModel = options.model ?? process.env.OPENAI_MODEL ?? 'default';
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.temperature = options.temperature ?? 0.2;
    this.extraHeaders = options.headers ?? {};
  }

  async generate(prompt: string, ctx?: AdapterContext): Promise<string> {
    const model =
      this.defaultModel !== 'default'
        ? this.defaultModel
        : ctx?.worker.model && ctx.worker.model !== 'default'
          ? ctx.worker.model
          : this.defaultModel;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('OpenAI-compatible request timed out')), this.timeoutMs);

    let abortListener: (() => void) | undefined;
    if (ctx?.signal) {
      if (ctx.signal.aborted) {
        clearTimeout(timer);
        throw new Error('Request aborted');
      }
      abortListener = () => controller.abort(new Error('Request aborted'));
      ctx.signal.addEventListener('abort', abortListener, { once: true });
    }

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...this.extraHeaders
      };
      if (this.apiKey) {
        headers['Authorization'] = `Bearer ${this.apiKey}`;
      }

      const res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: prompt }],
          temperature: this.temperature
        }),
        signal: controller.signal
      });

      if (res.status === 429) {
        const retryAfterSec = parseRetryAfterHeader(res.headers.get('retry-after'));
        const bodyText = await res.text().catch(() => '');
        throw new RateLimitError(
          retryAfterSec,
          bodyText ? `HTTP 429: ${bodyText}` : 'HTTP 429 Rate Limit Exceeded'
        );
      }

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        throw new Error(`OpenAI-compatible endpoint returned HTTP ${res.status}: ${bodyText}`);
      }

      const json = (await res.json()) as {
        choices?: Array<{
          message?: {
            content?: string | Array<{ type?: string; text?: string }>;
          };
        }>;
      };

      const rawContent = json.choices?.[0]?.message?.content;
      let text = '';
      if (typeof rawContent === 'string') {
        text = rawContent.trim();
      } else if (Array.isArray(rawContent)) {
        text = rawContent
          .map((part) => (typeof part.text === 'string' ? part.text : ''))
          .join('')
          .trim();
      }

      if (!text) {
        throw new Error('OpenAI-compatible endpoint returned empty message content');
      }
      return text;
    } finally {
      clearTimeout(timer);
      if (abortListener && ctx?.signal) {
        ctx.signal.removeEventListener('abort', abortListener);
      }
    }
  }
}
