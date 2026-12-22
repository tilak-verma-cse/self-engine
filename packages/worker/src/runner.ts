import os from 'node:os';
import WebSocket from 'ws';
import {
  ContextBundleSchema,
  HubToWorkerMsgSchema,
  type CapabilityTier,
  type TaskRecord,
  type WorkerProfile,
  type WorkerRole,
  type WorkerStatus,
  type WorkerToHubMsg
} from '@self-engine/protocol';
import { compilePrompt, parseDeliverableFromText } from './prompt-compiler.js';
import { RateLimitError, type WorkerAdapter } from './adapters/types.js';

export type WorkerTransportMode = 'auto' | 'ws' | 'http';

export interface WorkerRunnerOptions {
  hubUrl: string;
  token?: string;
  name: string;
  deviceId?: string;
  ownerLabel?: string;
  ownerEmail?: string | null;
  avatarUrl?: string | null;
  department: string;
  roles: WorkerRole[];
  tier?: CapabilityTier;
  provider?: string;
  model?: string;
  maxContextTokens?: number;
  adapter: WorkerAdapter;
  transport?: WorkerTransportMode;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  reconnectIntervalMs?: number;
  autoReconnect?: boolean;
  registerTimeoutMs?: number;
  onRegistered?: (worker: WorkerProfile) => void;
  onTaskStart?: (task: TaskRecord) => void;
  onTaskComplete?: (task: TaskRecord, deliverableRef: string) => void;
  onTaskFail?: (task: TaskRecord, reason: string) => void;
  onCooldown?: (task: TaskRecord, retryAfterSec: number, reason: string) => void;
  onDisconnect?: (code: number, reason: string) => void;
  onError?: (err: Error) => void;
}

interface RelayCapableAdapter extends WorkerAdapter {
  deliverRelayResponse?: (taskId: string, rawText: string) => void;
  setHubConfig?: (config: { hubUrl?: string; token?: string }) => void;
}

function deriveEndpoints(rawHubUrl: string, token?: string): { httpBaseUrl: string; wsUrl: string } {
  const trimmed = rawHubUrl.trim().replace(/\/+$/, '');
  let httpBaseUrl = trimmed;
  if (httpBaseUrl.startsWith('ws://')) {
    httpBaseUrl = `http://${httpBaseUrl.slice(5)}`;
  } else if (httpBaseUrl.startsWith('wss://')) {
    httpBaseUrl = `https://${httpBaseUrl.slice(6)}`;
  }
  if (httpBaseUrl.endsWith('/ws')) {
    httpBaseUrl = httpBaseUrl.slice(0, -3);
  }

  let wsBase = httpBaseUrl.startsWith('https://')
    ? `wss://${httpBaseUrl.slice(8)}`
    : `ws://${httpBaseUrl.replace(/^http:\/\//, '')}`;
  wsBase = `${wsBase}/ws`;

  const wsUrl = token ? `${wsBase}?token=${encodeURIComponent(token)}` : wsBase;
  return { httpBaseUrl, wsUrl };
}

export class WorkerRunner {
  readonly options: WorkerRunnerOptions;
  readonly adapter: WorkerAdapter;
  readonly httpBaseUrl: string;
  readonly wsUrl: string;

  private ws: WebSocket | null = null;
  private activeTransport: 'ws' | 'http' = 'ws';
  private _workerProfile: WorkerProfile | null = null;
  private _workerId: string | null = null;
  private _status: WorkerStatus = 'offline';
  private _activeTaskId: string | null = null;

  private stopped = false;
  private manualDisconnect = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private isPolling = false;
  private activeTaskAbort: AbortController | null = null;

  constructor(options: WorkerRunnerOptions) {
    this.options = options;
    this.adapter = options.adapter;
    const { httpBaseUrl, wsUrl } = deriveEndpoints(options.hubUrl, options.token);
    this.httpBaseUrl = httpBaseUrl;
    this.wsUrl = wsUrl;

    const relayAdapter = this.adapter as RelayCapableAdapter;
    if (typeof relayAdapter.setHubConfig === 'function') {
      relayAdapter.setHubConfig({ hubUrl: this.httpBaseUrl, token: this.options.token });
    }
  }

  get workerId(): string | null {
    return this._workerId;
  }

  get workerProfile(): WorkerProfile | null {
    return this._workerProfile;
  }

  get status(): WorkerStatus {
    return this._status;
  }

  get activeTaskId(): string | null {
    return this._activeTaskId;
  }

  get transportMode(): 'ws' | 'http' {
    return this.activeTransport;
  }

  get isConnected(): boolean {
    if (this.activeTransport === 'http') {
      return !this.stopped && !this.manualDisconnect && this._workerId !== null;
    }
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  private async postJson<T>(pathname: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const res = await fetch(`${this.httpBaseUrl}${pathname}`, {
      method: 'POST',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
      signal
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} on ${pathname}: ${text}`);
    }
    return (await res.json()) as T;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...(extra ?? {}) };
    if (this.options.token) {
      headers['Authorization'] = `Bearer ${this.options.token}`;
    }
    return headers;
  }

  private sendWs(msg: WorkerToHubMsg): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
    }
    const intervalMs = this.options.heartbeatIntervalMs ?? 15_000;
    this.heartbeatTimer = setInterval(() => {
      if (!this._workerId || this.stopped || this.manualDisconnect) return;
      if (this.activeTransport === 'http') {
        void this.postJson(`/api/workers/${encodeURIComponent(this._workerId)}/heartbeat`, {
          activeTaskId: this._activeTaskId
        }).catch((err) => {
          this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
        });
        return;
      }
      if (this.isConnected) {
        this.sendWs({
          type: 'worker:heartbeat',
          workerId: this._workerId,
          activeTaskId: this._activeTaskId
        });
      }
    }, intervalMs);
  }

  private buildRegistrationPayload(): Record<string, unknown> {
    return {
      name: this.options.name,
      deviceId: this.options.deviceId ?? os.hostname(),
      ownerLabel: this.options.ownerLabel ?? 'local-user',
      ownerEmail: this.options.ownerEmail ?? null,
      avatarUrl: this.options.avatarUrl ?? null,
      department: this.options.department,
      roles: this.options.roles,
      tier: this.options.tier ?? 'standard',
      provider: this.options.provider ?? this.adapter.name,
      model: this.options.model ?? 'default',
      maxContextTokens: this.options.maxContextTokens ?? 128_000
    };
  }

  async start(): Promise<WorkerProfile> {
    this.stopped = false;
    this.manualDisconnect = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    return this.connectWithTransport();
  }

  async reconnect(): Promise<WorkerProfile> {
    if (this.stopped) {
      this.stopped = false;
    }
    this.manualDisconnect = false;
    this.clearTimers();
    if (this.ws) {
      await this.closeSocket(false);
    }
    return this.connectWithTransport();
  }

  private async connectWithTransport(): Promise<WorkerProfile> {
    const mode = this.options.transport ?? 'auto';
    if (mode === 'http') {
      return this.startHttpPolling();
    }
    this.activeTransport = 'ws';
    try {
      return await this.connectAndRegister();
    } catch (err) {
      if (mode === 'auto' && !this.stopped && !this.manualDisconnect) {
        await this.closeSocket(true);
        return this.startHttpPolling();
      }
      throw err;
    }
  }

  private async startHttpPolling(): Promise<WorkerProfile> {
    this.activeTransport = 'http';
    await this.closeSocket(true);
    this.clearTimers();

    const data = await this.postJson<{ worker: WorkerProfile }>(
      '/api/workers/register',
      this.buildRegistrationPayload()
    );
    const worker = data.worker;
    this._workerProfile = worker;
    this._workerId = worker.id;
    this._status = worker.status;
    this.startHeartbeat();
    this.options.onRegistered?.(worker);
    this.scheduleNextPoll(0);
    return worker;
  }

  private scheduleNextPoll(delayMs = this.options.pollIntervalMs ?? 2500): void {
    if (this.stopped || this.manualDisconnect || this.activeTransport !== 'http') {
      return;
    }
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.pollTimer = setTimeout(() => {
      void this.pollOnce();
    }, delayMs);
  }

  private async pollOnce(): Promise<void> {
    if (
      this.stopped ||
      this.manualDisconnect ||
      this.activeTransport !== 'http' ||
      !this._workerId ||
      this.isPolling
    ) {
      return;
    }
    if (this._activeTaskId !== null) {
      this.scheduleNextPoll();
      return;
    }

    this.isPolling = true;
    let claimed = false;
    try {
      const res = await this.postJson<{ task: TaskRecord | null }>(
        `/api/workers/${encodeURIComponent(this._workerId)}/claim`,
        {}
      );
      if (res.task && !this.stopped && !this.manualDisconnect) {
        claimed = true;
        await this.handleTaskDispatch(res.task);
      }
    } catch (err) {
      if (!this.stopped && !this.manualDisconnect) {
        this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      this.isPolling = false;
      if (!this.stopped && !this.manualDisconnect && this.activeTransport === 'http') {
        this.scheduleNextPoll(claimed ? 0 : (this.options.pollIntervalMs ?? 2500));
      }
    }
  }

  async simulateDisconnect(): Promise<void> {
    this.manualDisconnect = true;
    this.clearTimers();
    if (this.activeTaskAbort) {
      this.activeTaskAbort.abort(new Error('Simulated WebSocket disconnect'));
      this.activeTaskAbort = null;
    }
    this._activeTaskId = null;
    this._status = 'offline';
    await this.closeSocket(true);
  }

  async disconnect(): Promise<void> {
    return this.simulateDisconnect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.manualDisconnect = true;
    this.clearTimers();
    if (this.activeTaskAbort) {
      this.activeTaskAbort.abort(new Error('Worker stopped'));
      this.activeTaskAbort = null;
    }
    this._activeTaskId = null;
    this._status = 'offline';
    await this.closeSocket(false);
  }

  private closeSocket(abrupt: boolean): Promise<void> {
    const socket = this.ws;
    if (!socket) return Promise.resolve();
    this.ws = null;

    if (socket.readyState === WebSocket.CLOSED) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      let resolved = false;
      const done = (): void => {
        if (!resolved) {
          resolved = true;
          clearTimeout(fallbackTimer);
          resolve();
        }
      };

      const fallbackTimer = setTimeout(done, 500);
      socket.once('close', done);

      try {
        if (abrupt) {
          socket.terminate();
        } else if (socket.readyState === WebSocket.OPEN) {
          socket.close(1000, 'worker shutdown');
        } else {
          socket.terminate();
        }
      } catch {
        done();
      }
    });
  }

  private connectAndRegister(): Promise<WorkerProfile> {
    return new Promise<WorkerProfile>((resolve, reject) => {
      const socket = this.options.token
        ? new WebSocket(this.wsUrl, { headers: { Authorization: `Bearer ${this.options.token}` } })
        : new WebSocket(this.wsUrl);
      this.ws = socket;

      let settled = false;
      const registerTimeoutMs = this.options.registerTimeoutMs ?? 15_000;
      const registerTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.terminate();
          reject(new Error(`Timed out waiting for worker registration after ${registerTimeoutMs}ms`));
        }
      }, registerTimeoutMs);

      const failPending = (err: Error): void => {
        if (!settled) {
          settled = true;
          clearTimeout(registerTimer);
          reject(err);
        }
      };

      socket.on('open', () => {
        if (this.ws !== socket || this.stopped) return;
        const regMsg: WorkerToHubMsg = {
          type: 'worker:register',
          ...(this.buildRegistrationPayload() as Omit<Extract<WorkerToHubMsg, { type: 'worker:register' }>, 'type'>)
        };
        socket.send(JSON.stringify(regMsg));
      });

      socket.on('message', (data) => {
        let rawJson: unknown;
        try {
          rawJson = JSON.parse(data.toString('utf8'));
        } catch (err) {
          this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
          return;
        }

        const parsed = HubToWorkerMsgSchema.safeParse(rawJson);
        if (!parsed.success) {
          this.options.onError?.(new Error(`Invalid Hub message: ${parsed.error.message}`));
          return;
        }

        const msg = parsed.data;
        switch (msg.type) {
          case 'registered': {
            this._workerProfile = msg.worker;
            this._workerId = msg.worker.id;
            this._status = msg.worker.status;
            this.startHeartbeat();
            if (!settled) {
              settled = true;
              clearTimeout(registerTimer);
              resolve(msg.worker);
            }
            this.options.onRegistered?.(msg.worker);
            break;
          }

          case 'task:dispatch': {
            void this.handleTaskDispatch(msg.task);
            break;
          }

          case 'task:cancelled': {
            if (this._activeTaskId === msg.taskId) {
              this.activeTaskAbort?.abort(new Error(`Task cancelled: ${msg.reason}`));
              this.activeTaskAbort = null;
              this._activeTaskId = null;
              this._status = 'idle';
            }
            break;
          }

          case 'relay:response': {
            const relayAdapter = this.adapter as RelayCapableAdapter;
            relayAdapter.deliverRelayResponse?.(msg.taskId, msg.rawText);
            break;
          }

          case 'pong':
            break;

          case 'error': {
            const err = new Error(`Hub error: ${msg.message}`);
            this.options.onError?.(err);
            failPending(err);
            break;
          }
        }
      });

      socket.on('error', (err) => {
        if (this.ws !== socket && settled) return;
        const error = err instanceof Error ? err : new Error(String(err));
        this.options.onError?.(error);
        failPending(error);
      });

      socket.on('close', (code, reasonBuf) => {
        clearTimeout(registerTimer);
        const isCurrent = this.ws === socket;
        if (isCurrent) {
          this.ws = null;
        }

        const wasSettled = settled;
        if (!settled) {
          settled = true;
          reject(new Error(`WebSocket closed before registration (code=${code})`));
        }

        if (!isCurrent) {
          return;
        }

        this.clearTimers();
        this._status = 'offline';
        const reason = reasonBuf.toString('utf8');
        this.options.onDisconnect?.(code, reason);

        if (!wasSettled) {
          return;
        }

        if (!this.stopped && !this.manualDisconnect && (this.options.autoReconnect ?? true)) {
          const delayMs = this.options.reconnectIntervalMs ?? 1000;
          this.reconnectTimer = setTimeout(() => {
            if (!this.stopped && !this.manualDisconnect) {
              void this.connectAndRegister().catch((err) => {
                this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
              });
            }
          }, delayMs);
        }
      });
    });
  }

  private async handleTaskDispatch(task: TaskRecord): Promise<void> {
    if (!this._workerProfile || !this._workerId) {
      return;
    }
    if (this.stopped || this.manualDisconnect) {
      return;
    }

    const abortController = new AbortController();
    this.activeTaskAbort = abortController;
    this._activeTaskId = task.id;
    this._status = 'busy';
    this.options.onTaskStart?.(task);

    try {
      // Zero-trust boundary: fetch ONLY the scoped ContextBundle from Hub HTTP API
      const ctxRes = await fetch(
        `${this.httpBaseUrl}/api/tasks/${encodeURIComponent(task.id)}/context`,
        {
          method: 'GET',
          headers: this.authHeaders(),
          signal: abortController.signal
        }
      );
      if (!ctxRes.ok) {
        const body = await ctxRes.text().catch(() => '');
        throw new Error(`Failed to fetch task context (HTTP ${ctxRes.status}): ${body}`);
      }
      const rawBundle = await ctxRes.json();
      const bundle = ContextBundleSchema.parse(rawBundle);

      if (abortController.signal.aborted) return;

      const prompt = compilePrompt(task, bundle);
      const rawOutput = await this.adapter.generate(prompt, {
        task,
        bundle,
        worker: this._workerProfile,
        signal: abortController.signal
      });

      if (abortController.signal.aborted || this.stopped || this.manualDisconnect) {
        return;
      }

      const deliverable = parseDeliverableFromText(rawOutput, task, this._workerProfile);

      const blobRes = await fetch(`${this.httpBaseUrl}/api/blobs`, {
        method: 'POST',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(deliverable),
        signal: abortController.signal
      });
      if (!blobRes.ok) {
        const body = await blobRes.text().catch(() => '');
        throw new Error(`Failed to upload deliverable blob (HTTP ${blobRes.status}): ${body}`);
      }

      const blobMeta = (await blobRes.json()) as { ref?: string };
      if (!blobMeta.ref) {
        throw new Error('Hub /api/blobs response missing ref');
      }

      if (abortController.signal.aborted || this.stopped || this.manualDisconnect) {
        return;
      }

      this._activeTaskId = null;
      this._status = 'idle';
      if (this.activeTransport === 'http') {
        await this.postJson(
          `/api/workers/${encodeURIComponent(this._workerId)}/complete`,
          {
            taskId: task.id,
            deliverableRef: blobMeta.ref,
            summary: deliverable.summary
          },
          abortController.signal
        );
      } else {
        this.sendWs({
          type: 'task:complete',
          workerId: this._workerId,
          taskId: task.id,
          deliverableRef: blobMeta.ref,
          summary: deliverable.summary
        });
      }
      this.options.onTaskComplete?.(task, blobMeta.ref);
    } catch (err) {
      if (abortController.signal.aborted || this.stopped || this.manualDisconnect) {
        return;
      }

      this._activeTaskId = null;
      if (err instanceof RateLimitError) {
        this._status = 'cooldown';
        if (this.activeTransport === 'http') {
          await this.postJson(`/api/workers/${encodeURIComponent(this._workerId)}/cooldown`, {
            taskId: task.id,
            retryAfterSec: err.retryAfterSec,
            reason: err.message
          }).catch(() => {});
        } else {
          this.sendWs({
            type: 'worker:cooldown',
            workerId: this._workerId,
            taskId: task.id,
            retryAfterSec: err.retryAfterSec,
            reason: err.message
          });
        }
        this.options.onCooldown?.(task, err.retryAfterSec, err.message);
        return;
      }

      const reason = err instanceof Error ? err.message : String(err);
      this._status = 'idle';
      if (this.activeTransport === 'http') {
        await this.postJson(`/api/workers/${encodeURIComponent(this._workerId)}/fail`, {
          taskId: task.id,
          reason
        }).catch(() => {});
      } else {
        this.sendWs({
          type: 'task:fail',
          workerId: this._workerId,
          taskId: task.id,
          reason
        });
      }
      this.options.onTaskFail?.(task, reason);
    } finally {
      if (this.activeTaskAbort === abortController) {
        this.activeTaskAbort = null;
      }
    }
  }
}
