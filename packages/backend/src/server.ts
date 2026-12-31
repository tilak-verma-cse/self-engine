import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import {
  DiscoveryStageSchema,
  EvidenceStanceSchema,
  HypothesisStatusSchema,
  KnowledgeDocKindSchema,
  NeedsYouKindSchema,
  NeedsYouStatusSchema,
  OneMindMissionKindSchema,
  SeatProviderSchema,
  SeatSourceSchema,
  SeatStatusSchema,
  ToolTierSchema,
  ContextBundleSchema,
  DeliverableSchema,
  getWorkflowPack,
  GovernanceModeSchema,
  matchesGlob,
  normalizeRepoPath,
  RelaySubmissionSchema,
  TaskStatusSchema,
  WORKFLOW_PACKS,
  WorkflowPackIdSchema,
  WorkerRoleSchema,
  WorkerStatusSchema,
  WorkerToHubMsgSchema,
  type ContextBundle,
  type DashboardEventMsg,
  type Deliverable,
  type HubToWorkerMsg,
  type TaskRecord,
  type WorkflowPackId,
  type WorkerProfile
} from '@self-engine/protocol';
import { normalizeBlobRef, type BlobStore } from '@self-engine/storage';
import { AuthManager, type AuthUser } from './auth.js';
import { GeminiDecisionsAdapter, type DecisionsReflexAdapter } from './decisions-adapter.js';
import { DiscoveryEngine } from './discovery.js';
import {
  compileContextPrompt,
  parseRawDeliverableText,
  resolveEffectiveAllowedPaths
} from './governance.js';
import { OneMindService } from './one-mind-service.js';
import {
  InMemoryOneMindStore,
  SqliteDiscoveryStore,
  SqliteOneMindStore,
  type OneMindStore
} from './one-mind-store.js';
import { ScopedToolBridge, type ScopedApprovalStatus } from './tool-bridge.js';
import type { SwarmBackend } from './types.js';

export interface HubServerOptions {
  backend: SwarmBackend;
  blobStore: BlobStore;
  port?: number;
  host?: string;
  repoRoot?: string;
  dashboardDistDir?: string;
  dispatchIntervalMs?: number;
  reapIntervalMs?: number;
  coordinatorToken?: string;
  requireAuth?: boolean;
  authSecret?: string;
  googleClientId?: string;
  googleClientSecret?: string;
  googleRedirectUri?: string;
  verifyExternalToken?: (token: string) => Promise<AuthUser | null>;
  discoveryEngine?: DiscoveryEngine;
  decisionsAdapter?: DecisionsReflexAdapter;
  toolBridge?: ScopedToolBridge;
}

const MAX_CONTEXT_FILES = 50;
const MAX_CONTEXT_BYTES = 256 * 1024;
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', '.self-engine']);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
};

class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export class HubServer {
  readonly backend: SwarmBackend;
  readonly blobStore: BlobStore;
  readonly auth: AuthManager;
  readonly discovery: DiscoveryEngine;
  readonly decisionsAdapter: DecisionsReflexAdapter;
  readonly toolBridge: ScopedToolBridge;
  readonly oneMind: OneMindService;

  private readonly host: string;
  private readonly requestedPort: number;
  private readonly repoRoot: string | null;
  private readonly dashboardDistDir: string;
  private readonly dispatchIntervalMs: number;
  private readonly reapIntervalMs: number;

  private httpServer: Server | null = null;
  private wssWorker: WebSocketServer | null = null;
  private wssDashboard: WebSocketServer | null = null;

  private readonly workerSockets = new Map<string, WebSocket>();
  private readonly dashboardSockets = new Set<WebSocket>();
  private readonly blobContentTypes = new Map<string, string>();

  private dispatchTimer: ReturnType<typeof setInterval> | null = null;
  private reapTimer: ReturnType<typeof setInterval> | null = null;
  private initPromise: Promise<void> | null = null;
  private lastServerlessReapMs = 0;
  private dispatching = false;
  private dispatchPending = false;
  private reaping = false;
  private actualPort = 0;

  constructor(opts: HubServerOptions) {
    this.backend = opts.backend;
    this.blobStore = opts.blobStore;
    this.host = opts.host ?? '127.0.0.1';
    this.requestedPort = opts.port ?? 4040;
    this.repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : null;

    const here = path.dirname(fileURLToPath(import.meta.url));
    this.dashboardDistDir = opts.dashboardDistDir
      ? path.resolve(opts.dashboardDistDir)
      : path.resolve(here, '..', '..', 'dashboard', 'dist');

    this.dispatchIntervalMs = opts.dispatchIntervalMs ?? 250;
    this.reapIntervalMs = opts.reapIntervalMs ?? 2000;

    this.auth = new AuthManager({
      mode: opts.backend.mode,
      requireAuth: opts.requireAuth,
      coordinatorToken: opts.coordinatorToken,
      authSecret: opts.authSecret,
      googleClientId: opts.googleClientId,
      googleClientSecret: opts.googleClientSecret,
      googleRedirectUri: opts.googleRedirectUri,
      verifyExternalToken: opts.verifyExternalToken
    });
    const maybeBackendWithDb = opts.backend as unknown as {
      getDatabase?: () => DatabaseSyncType;
    };
    const db =
      typeof maybeBackendWithDb.getDatabase === 'function'
        ? maybeBackendWithDb.getDatabase()
        : null;

    this.discovery =
      opts.discoveryEngine ??
      new DiscoveryEngine(db ? { store: new SqliteDiscoveryStore(db) } : {});

    this.decisionsAdapter = opts.decisionsAdapter ?? new GeminiDecisionsAdapter();
    this.toolBridge =
      opts.toolBridge ??
      new ScopedToolBridge({
        allowedRoots: [this.repoRoot ?? process.cwd()],
        db
      });

    const oneMindStore: OneMindStore = db
      ? new SqliteOneMindStore(db)
      : new InMemoryOneMindStore();

    this.oneMind = new OneMindService({
      backend: opts.backend,
      store: oneMindStore,
      discovery: this.discovery,
      decisions: this.decisionsAdapter,
      toolBridge: this.toolBridge,
      repoRoot: this.repoRoot,
      ensureDepartment: async (deptName: string) => {
        const depts = await this.backend.listDepartments();
        if (!depts.some((d) => d.name === deptName)) {
          await this.applyWorkflowPack('software-company');
        }
      },
      onDashboardEvent: (msg) => this.broadcastDashboard(msg),
      onScheduleDispatch: () => this.scheduleDispatch()
    });
  }

  get port(): number {
    return this.actualPort;
  }

  get url(): string {
    return `http://${this.host}:${this.actualPort}`;
  }

  private ensureInitialized(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.backend
        .ensureDefaultProject()
        .then(() => undefined)
        .catch((err) => {
          this.initPromise = null;
          throw err;
        });
    }
    return this.initPromise;
  }

  private async reapExpiredLeasesThrottled(projectId?: string): Promise<void> {
    const now = Date.now();
    if (now - this.lastServerlessReapMs < 15_000) return;
    this.lastServerlessReapMs = now;
    const reaped = await this.backend.reapExpiredLeases(projectId);
    for (const r of reaped) {
      const task = await this.backend.getTask(r.taskId);
      if (task) this.broadcastDashboard({ type: 'task:updated', task });
      if (r.workerId) {
        const worker = await this.backend.getWorker(r.workerId);
        if (worker) this.broadcastDashboard({ type: 'worker:updated', worker });
      }
      if (r.escalationMessage) {
        this.broadcastDashboard({ type: 'board:message', message: r.escalationMessage });
      }
    }
  }

  public async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await this.ensureInitialized();
    await this.handleHttp(req, res);
  }

  async start(): Promise<{ port: number; url: string }> {
    if (this.httpServer) {
      return { port: this.actualPort, url: this.url };
    }

    await this.ensureInitialized();

    this.wssWorker = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
    this.wssDashboard = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });

    this.wssWorker.on('connection', (ws) => this.handleWorkerWs(ws));
    this.wssDashboard.on('connection', (ws) => void this.handleDashboardWs(ws));

    this.httpServer = createServer((req, res) => {
      void this.handleHttp(req, res);
    });

    this.httpServer.on('upgrade', (req, socket, head) => {
      let reqUrl: URL;
      try {
        reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      } catch {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
      }
      const pathname = reqUrl.pathname;

      if (pathname !== '/ws' && pathname !== '/ws/dashboard') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }

      if (this.auth.isAuthRequired) {
        const user = this.auth.authenticateRequest(req, reqUrl);
        if (!user) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
      }

      if (pathname === '/ws') {
        this.wssWorker!.handleUpgrade(req, socket, head, (ws) => {
          this.wssWorker!.emit('connection', ws, req);
        });
      } else {
        this.wssDashboard!.handleUpgrade(req, socket, head, (ws) => {
          this.wssDashboard!.emit('connection', ws, req);
        });
      }
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      this.httpServer!.once('error', onError);
      this.httpServer!.listen(this.requestedPort, this.host, () => {
        this.httpServer!.off('error', onError);
        const addr = this.httpServer!.address();
        if (addr && typeof addr === 'object') {
          this.actualPort = addr.port;
        } else {
          this.actualPort = this.requestedPort;
        }
        resolve();
      });
    });

    this.dispatchTimer = setInterval(() => {
      void this.runDispatchCycle();
    }, this.dispatchIntervalMs);
    this.dispatchTimer.unref?.();

    this.reapTimer = setInterval(() => {
      void this.runReapCycle();
    }, this.reapIntervalMs);
    this.reapTimer.unref?.();

    return { port: this.actualPort, url: this.url };
  }

  async stop(): Promise<void> {
    if (this.dispatchTimer) {
      clearInterval(this.dispatchTimer);
      this.dispatchTimer = null;
    }
    if (this.reapTimer) {
      clearInterval(this.reapTimer);
      this.reapTimer = null;
    }

    for (const ws of this.workerSockets.values()) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.workerSockets.clear();

    for (const ws of this.dashboardSockets) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.dashboardSockets.clear();

    await Promise.all([
      new Promise<void>((resolve) =>
        this.wssWorker ? this.wssWorker.close(() => resolve()) : resolve()
      ),
      new Promise<void>((resolve) =>
        this.wssDashboard ? this.wssDashboard.close(() => resolve()) : resolve()
      ),
      new Promise<void>((resolve) =>
        this.httpServer ? this.httpServer.close(() => resolve()) : resolve()
      )
    ]);

    this.wssWorker = null;
    this.wssDashboard = null;
    this.httpServer = null;
  }

  private sendWorkerMsg(ws: WebSocket, msg: HubToWorkerMsg): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  private broadcastDashboard(msg: DashboardEventMsg): void {
    if (this.dashboardSockets.size === 0) return;
    const payload = JSON.stringify(msg);
    for (const ws of this.dashboardSockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }
  }

  private scheduleDispatch(): void {
    if (this.dispatching) {
      this.dispatchPending = true;
      return;
    }
    queueMicrotask(() => {
      void this.runDispatchCycle();
    });
  }

  async runDispatchCycle(): Promise<void> {
    if (this.dispatching) {
      this.dispatchPending = true;
      return;
    }
    this.dispatching = true;
    try {
      do {
        this.dispatchPending = false;
        const project = await this.backend.getProject();

        const recovered = await this.backend.sweepExpiredCooldowns(project.id);
        for (const w of recovered) {
          this.broadcastDashboard({ type: 'worker:updated', worker: w });
        }

        if (this.workerSockets.size === 0) continue;

        const queuedTasks = await this.backend.listTasks({ status: 'queued' }, project.id);
        if (queuedTasks.length === 0) continue;

        const idleWorkers = await this.backend.listWorkers({ status: 'idle' }, project.id);
        for (const w of idleWorkers) {
          const ws = this.workerSockets.get(w.id);
          if (!ws || ws.readyState !== WebSocket.OPEN) continue;

          const claimed = await this.backend.claimNextTask(project.id, w.id);
          if (!claimed) continue;

          const updatedWorker = await this.backend.getWorker(w.id);
          this.sendWorkerMsg(ws, { type: 'task:dispatch', task: claimed });
          this.broadcastDashboard({ type: 'task:updated', task: claimed });
          if (updatedWorker) {
            this.broadcastDashboard({ type: 'worker:updated', worker: updatedWorker });
          }
        }
      } while (this.dispatchPending);
    } catch {
      // keep background loop alive
    } finally {
      this.dispatching = false;
    }
  }

  async runReapCycle(): Promise<void> {
    if (this.reaping) return;
    this.reaping = true;
    try {
      const project = await this.backend.getProject();
      const recovered = await this.backend.sweepExpiredCooldowns(project.id);
      for (const w of recovered) {
        this.broadcastDashboard({ type: 'worker:updated', worker: w });
      }

      const reaped = await this.backend.reapExpiredLeases(project.id);
      if (reaped.length > 0) {
        for (const item of reaped) {
          const t = await this.backend.getTask(item.taskId);
          if (t) this.broadcastDashboard({ type: 'task:updated', task: t });
          if (item.workerId) {
            const w = await this.backend.getWorker(item.workerId);
            if (w) this.broadcastDashboard({ type: 'worker:updated', worker: w });
          }
          if (item.escalationMessage) {
            this.broadcastDashboard({ type: 'board:message', message: item.escalationMessage });
          }
        }
        this.scheduleDispatch();
      } else if (recovered.length > 0) {
        this.scheduleDispatch();
      }
    } catch {
      // keep reaper loop alive
    } finally {
      this.reaping = false;
    }
  }

  private async handleDashboardWs(ws: WebSocket): Promise<void> {
    this.dashboardSockets.add(ws);
    ws.on('close', () => {
      this.dashboardSockets.delete(ws);
    });
    ws.on('error', () => {
      this.dashboardSockets.delete(ws);
    });

    try {
      const snap = await this.backend.getStateSnapshot();
      if (ws.readyState === WebSocket.OPEN) {
        const msg: DashboardEventMsg = {
          type: 'snapshot',
          project: snap.project,
          workers: snap.workers,
          tasks: snap.tasks,
          messages: snap.messages
        };
        ws.send(JSON.stringify(msg));
      }
      const oneMindSnap = await this.oneMind.getState(snap.project.id);
      if (ws.readyState === WebSocket.OPEN) {
        const oneMindMsg: DashboardEventMsg = {
          type: 'onemind:snapshot',
          seats: oneMindSnap.seats,
          missions: oneMindSnap.missions,
          needsYou: oneMindSnap.needsYou
        };
        ws.send(JSON.stringify(oneMindMsg));
      }
    } catch {
      // ignore if closed before snapshot completes
    }
  }

  private handleWorkerWs(ws: WebSocket): void {
    let boundWorkerId: string | null = null;

    ws.on('close', () => {
      if (boundWorkerId && this.workerSockets.get(boundWorkerId) === ws) {
        this.workerSockets.delete(boundWorkerId);
        void this.backend.setWorkerOffline(boundWorkerId).then((w) => {
          if (w) this.broadcastDashboard({ type: 'worker:updated', worker: w });
        });
      }
    });

    ws.on('error', () => {
      // Let 'close' handle socket cleanup and the 'offline' state transition.
    });

    ws.on('message', (raw) => {
      void (async () => {
        try {
          const text = typeof raw === 'string' ? raw : raw.toString('utf8');
          const parsedJson = JSON.parse(text) as unknown;
          const parsed = WorkerToHubMsgSchema.safeParse(parsedJson);
          if (!parsed.success) {
            this.sendWorkerMsg(ws, {
              type: 'error',
              message: `Invalid message: ${parsed.error.issues.map((i) => i.message).join('; ')}`
            });
            return;
          }

          const msg = parsed.data;
          switch (msg.type) {
            case 'ping': {
              this.sendWorkerMsg(ws, { type: 'pong', ts: new Date().toISOString() });
              break;
            }
            case 'worker:register': {
              const worker = await this.backend.registerWorker({
                name: msg.name,
                deviceId: msg.deviceId,
                ownerLabel: msg.ownerLabel,
                ownerEmail: msg.ownerEmail ?? null,
                avatarUrl: msg.avatarUrl ?? null,
                department: msg.department,
                roles: msg.roles,
                tier: msg.tier,
                provider: msg.provider,
                model: msg.model,
                maxContextTokens: msg.maxContextTokens
              });
              boundWorkerId = worker.id;
              const prev = this.workerSockets.get(worker.id);
              if (prev && prev !== ws) {
                try {
                  prev.close();
                } catch {
                  // ignore
                }
              }
              this.workerSockets.set(worker.id, ws);
              this.sendWorkerMsg(ws, { type: 'registered', worker });
              this.broadcastDashboard({ type: 'worker:updated', worker });
              this.scheduleDispatch();
              break;
            }
            case 'worker:heartbeat': {
              if (!boundWorkerId || msg.workerId !== boundWorkerId) {
                this.sendWorkerMsg(ws, {
                  type: 'error',
                  message: 'Unauthorized workerId for heartbeat on this socket'
                });
                break;
              }
              await this.backend.heartbeatWorker(msg.workerId, msg.activeTaskId);
              break;
            }
            case 'task:complete': {
              if (!boundWorkerId || msg.workerId !== boundWorkerId) {
                this.sendWorkerMsg(ws, {
                  type: 'error',
                  message: 'Unauthorized workerId for task:complete on this socket'
                });
                break;
              }
              const buf = await this.blobStore.get(msg.deliverableRef);
              const deliverable = DeliverableSchema.parse(JSON.parse(buf.toString('utf8')));
              const res = await this.backend.submitDeliverable(
                msg.taskId,
                msg.workerId,
                deliverable,
                msg.deliverableRef
              );
              this.broadcastDashboard({ type: 'task:updated', task: res.task });
              this.broadcastDashboard({ type: 'worker:updated', worker: res.worker });
              for (const st of res.spawnedSubtasks) {
                this.broadcastDashboard({ type: 'task:updated', task: st });
              }
              for (const bm of res.boardMessages) {
                this.broadcastDashboard({ type: 'board:message', message: bm });
              }
              this.scheduleDispatch();
              break;
            }
            case 'task:fail': {
              if (!boundWorkerId || msg.workerId !== boundWorkerId) {
                this.sendWorkerMsg(ws, {
                  type: 'error',
                  message: 'Unauthorized workerId for task:fail on this socket'
                });
                break;
              }
              const res = await this.backend.failTask(msg.taskId, msg.workerId, msg.reason);
              this.broadcastDashboard({ type: 'task:updated', task: res.task });
              this.broadcastDashboard({ type: 'worker:updated', worker: res.worker });
              for (const bm of res.boardMessages) {
                this.broadcastDashboard({ type: 'board:message', message: bm });
              }
              this.scheduleDispatch();
              break;
            }
            case 'worker:cooldown': {
              if (!boundWorkerId || msg.workerId !== boundWorkerId) {
                this.sendWorkerMsg(ws, {
                  type: 'error',
                  message: 'Unauthorized workerId for worker:cooldown on this socket'
                });
                break;
              }
              const res = await this.backend.cooldownWorker(
                msg.workerId,
                msg.retryAfterSec,
                msg.reason,
                msg.taskId ?? undefined
              );
              this.broadcastDashboard({ type: 'worker:updated', worker: res.worker });
              if (res.releasedTask) {
                this.broadcastDashboard({ type: 'task:updated', task: res.releasedTask });
              }
              this.scheduleDispatch();
              break;
            }
          }
        } catch (err) {
          this.sendWorkerMsg(ws, {
            type: 'error',
            message: err instanceof Error ? err.message : String(err)
          });
        }
      })();
    });
  }

  async buildContextBundle(task: TaskRecord): Promise<ContextBundle> {
    if (task.contextBundleRef) {
      const buf = await this.blobStore.get(task.contextBundleRef);
      return ContextBundleSchema.parse(JSON.parse(buf.toString('utf8')));
    }

    const depts = await this.backend.listDepartments(task.projectId);
    const dept = depts.find((d) => d.name === task.department) ?? null;
    const effectiveAllowed = resolveEffectiveAllowedPaths(task, dept);

    const brainDocs: Record<string, string> = {};
    for (const key of task.brainKeys) {
      const doc = await this.backend.getBrainDoc(key, task.projectId);
      if (doc) {
        brainDocs[key] = doc.content;
      }
    }

    const files: Record<string, string> = {};
    if (this.repoRoot && effectiveAllowed.length > 0 && existsSync(this.repoRoot)) {
      const realRoot = realpathSync(this.repoRoot);
      let totalBytes = 0;
      let fileCount = 0;

      const walk = (dirAbs: string, relBase: string): void => {
        if (fileCount >= MAX_CONTEXT_FILES || totalBytes >= MAX_CONTEXT_BYTES) return;
        const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name)
        );
        for (const entry of entries) {
          if (fileCount >= MAX_CONTEXT_FILES || totalBytes >= MAX_CONTEXT_BYTES) break;
          if (IGNORED_DIRS.has(entry.name)) continue;
          if (entry.name === '.env' || entry.name.startsWith('.env.')) continue;

          const fullPath = path.join(dirAbs, entry.name);
          const relPathRaw = relBase ? `${relBase}/${entry.name}` : entry.name;
          const normRel = normalizeRepoPath(relPathRaw);
          if (!normRel) continue;

          let stat;
          try {
            stat = lstatSync(fullPath);
          } catch {
            continue;
          }
          if (stat.isSymbolicLink()) continue;

          if (stat.isDirectory()) {
            walk(fullPath, normRel);
            continue;
          }

          if (!stat.isFile()) continue;

          try {
            const realFile = realpathSync(fullPath);
            if (!realFile.startsWith(`${realRoot}${path.sep}`) && realFile !== realRoot) {
              continue;
            }
          } catch {
            continue;
          }

          if (!effectiveAllowed.some((pat) => matchesGlob(normRel, pat))) {
            continue;
          }

          const rawBuf = readFileSync(fullPath);
          if (totalBytes + rawBuf.byteLength > MAX_CONTEXT_BYTES) {
            continue;
          }

          files[normRel] = rawBuf.toString('utf8');
          totalBytes += rawBuf.byteLength;
          fileCount++;
        }
      };

      walk(realRoot, '');
    }

    return {
      taskId: task.id,
      department: task.department,
      departmentOwnedPaths: dept?.ownedPaths ?? [],
      allowedPaths: task.allowedPaths,
      brainDocs,
      files,
      createdAt: new Date().toISOString()
    };
  }

  private rememberBlobContentType(ref: string, contentType: string): void {
    if (this.blobContentTypes.size >= 5000) {
      const firstKey = this.blobContentTypes.keys().next().value;
      if (firstKey) this.blobContentTypes.delete(firstKey);
    }
    this.blobContentTypes.set(ref, contentType);
  }

  private async readBodyBuffer(req: IncomingMessage, maxBytes = 10 * 1024 * 1024): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buf.byteLength;
      if (total > maxBytes) {
        throw new HttpError(413, 'Request body too large');
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  }

  private async readJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
    const buf = await this.readBodyBuffer(req);
    if (buf.byteLength === 0) return {} as T;
    try {
      return JSON.parse(buf.toString('utf8')) as T;
    } catch {
      throw new HttpError(400, 'Invalid JSON body');
    }
  }

  private sendJson(
    res: ServerResponse,
    status: number,
    data: unknown,
    extraHeaders?: Record<string, string>
  ): void {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      ...extraHeaders
    });
    res.end(body);
  }

  private isPublicApiRoute(method: string, pathname: string): boolean {
    if (method === 'GET' && pathname === '/api/health') return true;
    if (method === 'GET' && pathname === '/api/packs') return true;
    if (method === 'GET' && pathname === '/api/auth/me') return true;
    if (method === 'POST' && pathname === '/api/auth/dev-login') return true;
    if (method === 'GET' && pathname === '/api/auth/google/url') return true;
    if (method === 'GET' && pathname === '/api/auth/google/callback') return true;
    return false;
  }

  async applyWorkflowPack(
    packId: WorkflowPackId,
    overwrite = false
  ): Promise<{
    applied: true;
    packId: WorkflowPackId;
    departmentsCreated: string[];
    brainDocsWritten: string[];
  }> {
    const pack = getWorkflowPack(packId);
    const existingDepts = await this.backend.listDepartments();
    const existingDeptNames = new Set(existingDepts.map((d) => d.name));
    const departmentsCreated: string[] = [];

    for (const dept of pack.departments) {
      if (!existingDeptNames.has(dept.name)) {
        await this.backend.createDepartment({
          name: dept.name,
          description: dept.description,
          ownedPaths: dept.ownedPaths
        });
        existingDeptNames.add(dept.name);
        departmentsCreated.push(dept.name);
      }
    }

    const brainDocsWritten: string[] = [];
    for (const [key, content] of Object.entries(pack.brainTemplates)) {
      const existingDoc = await this.backend.getBrainDoc(key);
      if (!existingDoc || overwrite) {
        const doc = await this.backend.putBrainDoc(key, content, 'pack-bootstrap');
        this.broadcastDashboard({ type: 'brain:updated', doc });
        brainDocsWritten.push(key);
      }
    }

    const announcement = await this.backend.postBoardMessage({
      room: 'general',
      author: 'system',
      kind: 'chat',
      body: `Applied workflow pack "${pack.name}" (${pack.id}): ${departmentsCreated.length} department(s) created, ${brainDocsWritten.length} brain doc(s) written.`
    });
    this.broadcastDashboard({ type: 'board:message', message: announcement });

    return {
      applied: true,
      packId: pack.id,
      departmentsCreated,
      brainDocsWritten
    };
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    let reqUrl: URL;
    let origin: string;
    try {
      origin = `http://${req.headers.host ?? `${this.host}:${this.actualPort}`}`;
      reqUrl = new URL(req.url ?? '/', origin);
    } catch {
      this.sendJson(res, 400, { error: 'Bad Request: malformed URL or Host header' });
      return;
    }
    const pathname = reqUrl.pathname;

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization'
      });
      res.end();
      return;
    }

    try {
      if (!pathname.startsWith('/api/') && pathname !== '/api') {
        if (method === 'GET') {
          this.serveStaticDashboard(pathname, res);
          return;
        }
        throw new HttpError(404, 'Not found');
      }

      if (this.auth.isAuthRequired && !this.isPublicApiRoute(method, pathname)) {
        const user = await this.auth.authenticateRequestAsync(req, reqUrl);
        if (!user) {
          throw new HttpError(401, 'Unauthorized');
        }
      }

      // Auth & Health
      if (method === 'GET' && pathname === '/api/health') {
        const project = await this.backend.getProject();
        this.sendJson(res, 200, { ok: true, mode: this.backend.mode, project });
        return;
      }

      if (method === 'GET' && pathname === '/api/auth/me') {
        const user = await this.auth.authenticateRequestAsync(req, reqUrl);
        this.sendJson(res, 200, { authenticated: Boolean(user), user });
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/dev-login') {
        if (process.env.SELF_ENGINE_DISABLE_DEV_LOGIN === 'true') {
          throw new HttpError(403, 'dev-login is disabled on this server');
        }
        const body = await this.readJsonBody<{ name?: string; email?: string | null }>(req);
        const name = typeof body.name === 'string' && body.name.trim() ? body.name : 'local-user';
        const result = this.auth.devLogin(name, body.email ?? null);
        this.sendJson(res, 200, result, {
          'Set-Cookie': `se_session=${encodeURIComponent(result.token)}; HttpOnly; Path=/; SameSite=Lax`
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/auth/google/url') {
        this.sendJson(res, 200, this.auth.getGoogleAuthUrl(origin));
        return;
      }

      if (method === 'GET' && pathname === '/api/auth/google/callback') {
        const code = reqUrl.searchParams.get('code');
        if (!code) throw new HttpError(400, 'Missing code query parameter');
        const { token } = await this.auth.exchangeGoogleCode(code, origin);
        res.writeHead(302, {
          Location: `/?token=${encodeURIComponent(token)}`,
          'Set-Cookie': `se_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax`
        });
        res.end();
        return;
      }

      // State, Governance, Packs, Departments
      if (method === 'GET' && pathname === '/api/packs') {
        this.sendJson(res, 200, { packs: WORKFLOW_PACKS });
        return;
      }

      if (method === 'POST' && pathname === '/api/packs/apply') {
        const body = await this.readJsonBody<{ packId?: unknown; overwrite?: unknown }>(req);
        const parsedPackId = WorkflowPackIdSchema.safeParse(body.packId);
        if (!parsedPackId.success) {
          throw new HttpError(
            400,
            'Invalid packId; expected "software-company" or "discovery-lab"'
          );
        }
        const result = await this.applyWorkflowPack(
          parsedPackId.data,
          Boolean(body.overwrite)
        );
        this.sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/state') {
        await this.reapExpiredLeasesThrottled();
        const snap = await this.backend.getStateSnapshot();
        this.sendJson(res, 200, snap);
        return;
      }

      if (method === 'PATCH' && pathname === '/api/project/governance') {
        const body = await this.readJsonBody<{
          mode?: unknown;
          governanceMode?: unknown;
          maxSubtasksPerMission?: number;
          quarantineAfterFailures?: number;
          defaultLeaseTtlSec?: number;
        }>(req);
        const mode = GovernanceModeSchema.parse(body.mode ?? body.governanceMode);
        const project = await this.backend.updateGovernance({
          mode,
          maxSubtasksPerMission: body.maxSubtasksPerMission,
          quarantineAfterFailures: body.quarantineAfterFailures,
          defaultLeaseTtlSec: body.defaultLeaseTtlSec
        });
        this.broadcastDashboard({ type: 'project:updated', project });
        this.sendJson(res, 200, { project });
        return;
      }

      if (method === 'GET' && pathname === '/api/departments') {
        const departments = await this.backend.listDepartments();
        this.sendJson(res, 200, { departments });
        return;
      }

      if (method === 'POST' && pathname === '/api/departments') {
        const body = await this.readJsonBody<{
          name?: string;
          description?: string;
          ownedPaths?: string[];
          managerWorkerId?: string | null;
        }>(req);
        if (!body.name || typeof body.name !== 'string') {
          throw new HttpError(400, 'Department name is required');
        }
        const department = await this.backend.createDepartment({
          name: body.name,
          description: body.description,
          ownedPaths: body.ownedPaths,
          managerWorkerId: body.managerWorkerId
        });
        this.sendJson(res, 201, { department });
        return;
      }

      // Workers
      if (method === 'GET' && pathname === '/api/workers') {
        const department = reqUrl.searchParams.get('department') || undefined;
        const statusParam = reqUrl.searchParams.get('status') || undefined;
        const roleParam = reqUrl.searchParams.get('role') || undefined;
        const workers = await this.backend.listWorkers({
          department,
          status: statusParam ? WorkerStatusSchema.parse(statusParam) : undefined,
          role: roleParam ? WorkerRoleSchema.parse(roleParam) : undefined
        });
        this.sendJson(res, 200, { workers });
        return;
      }

      if (method === 'POST' && pathname === '/api/workers/register') {
        const body = await this.readJsonBody<{
          name?: string;
          deviceId?: string;
          ownerLabel?: string;
          ownerEmail?: string | null;
          avatarUrl?: string | null;
          department?: string;
          roles?: unknown;
          tier?: WorkerProfile['tier'];
          provider?: string;
          model?: string;
          maxContextTokens?: number;
        }>(req);
        if (!body.name || !body.department || !body.provider || !Array.isArray(body.roles)) {
          throw new HttpError(400, 'Missing required worker registration fields');
        }
        const roles = body.roles.map((r) => WorkerRoleSchema.parse(r));
        const authUser = await this.auth.authenticateRequestAsync(req, reqUrl);
        const worker = await this.backend.registerWorker({
          name: body.name,
          deviceId: body.deviceId,
          ownerLabel: body.ownerLabel ?? authUser?.name,
          ownerEmail: body.ownerEmail ?? authUser?.email ?? null,
          avatarUrl: body.avatarUrl ?? authUser?.avatarUrl ?? null,
          department: body.department,
          roles,
          tier: body.tier,
          provider: body.provider,
          model: body.model,
          maxContextTokens: body.maxContextTokens
        });
        this.broadcastDashboard({ type: 'worker:updated', worker });
        this.sendJson(res, 200, { worker });
        return;
      }

      const workerHeartbeatMatch = /^\/api\/workers\/([^/]+)\/heartbeat$/.exec(pathname);
      if (method === 'POST' && workerHeartbeatMatch) {
        const workerId = decodeURIComponent(workerHeartbeatMatch[1]);
        const body = await this.readJsonBody<{ activeTaskId?: string | null }>(req);
        const worker = await this.backend.heartbeatWorker(workerId, body.activeTaskId);
        this.sendJson(res, 200, { worker });
        return;
      }

      const workerCooldownMatch = /^\/api\/workers\/([^/]+)\/cooldown$/.exec(pathname);
      if (method === 'POST' && workerCooldownMatch) {
        const workerId = decodeURIComponent(workerCooldownMatch[1]);
        const body = await this.readJsonBody<{
          retryAfterSec?: number;
          reason?: string;
          taskId?: string;
        }>(req);
        const retryAfterSec =
          typeof body.retryAfterSec === 'number' && body.retryAfterSec > 0
            ? body.retryAfterSec
            : 5;
        const result = await this.backend.cooldownWorker(
          workerId,
          retryAfterSec,
          body.reason ?? 'rate_limit',
          body.taskId
        );
        this.broadcastDashboard({ type: 'worker:updated', worker: result.worker });
        if (result.releasedTask) {
          this.broadcastDashboard({ type: 'task:updated', task: result.releasedTask });
          this.scheduleDispatch();
        }
        this.sendJson(res, 200, { ok: true, result, worker: result.worker });
        return;
      }

      const workerCompleteMatch = /^\/api\/workers\/([^/]+)\/complete$/.exec(pathname);
      if (method === 'POST' && workerCompleteMatch) {
        const workerId = decodeURIComponent(workerCompleteMatch[1]);
        const body = await this.readJsonBody<{
          taskId?: string;
          deliverableRef?: string;
          summary?: string;
        }>(req);
        if (!body.taskId || !body.deliverableRef) {
          throw new HttpError(400, 'taskId and deliverableRef are required');
        }
        const buf = await this.blobStore.get(body.deliverableRef);
        const deliverable = DeliverableSchema.parse(JSON.parse(buf.toString('utf8')));
        const result = await this.backend.submitDeliverable(
          body.taskId,
          workerId,
          deliverable,
          body.deliverableRef
        );
        this.broadcastDashboard({ type: 'task:updated', task: result.task });
        this.broadcastDashboard({ type: 'worker:updated', worker: result.worker });
        for (const st of result.spawnedSubtasks) {
          this.broadcastDashboard({ type: 'task:updated', task: st });
        }
        for (const bm of result.boardMessages) {
          this.broadcastDashboard({ type: 'board:message', message: bm });
        }
        this.scheduleDispatch();
        this.sendJson(res, 200, { ok: true, result });
        return;
      }

      const workerFailMatch = /^\/api\/workers\/([^/]+)\/fail$/.exec(pathname);
      if (method === 'POST' && workerFailMatch) {
        const workerId = decodeURIComponent(workerFailMatch[1]);
        const body = await this.readJsonBody<{ taskId?: string; reason?: string }>(req);
        if (!body.taskId) {
          throw new HttpError(400, 'taskId is required');
        }
        const result = await this.backend.failTask(
          body.taskId,
          workerId,
          body.reason ?? 'Worker reported failure'
        );
        this.broadcastDashboard({ type: 'task:updated', task: result.task });
        this.broadcastDashboard({ type: 'worker:updated', worker: result.worker });
        for (const bm of result.boardMessages) {
          this.broadcastDashboard({ type: 'board:message', message: bm });
        }
        this.scheduleDispatch();
        this.sendJson(res, 200, { ok: true, result });
        return;
      }

      const workerClaimMatch = /^\/api\/workers\/([^/]+)\/claim$/.exec(pathname);
      if (method === 'POST' && workerClaimMatch) {
        const workerId = decodeURIComponent(workerClaimMatch[1]);
        const project = await this.backend.getProject();
        await this.reapExpiredLeasesThrottled(project.id);
        const task = await this.backend.claimNextTask(project.id, workerId);
        if (task) {
          this.broadcastDashboard({ type: 'task:updated', task });
          const worker = await this.backend.getWorker(workerId);
          if (worker) this.broadcastDashboard({ type: 'worker:updated', worker });
        }
        this.sendJson(res, 200, { task });
        return;
      }

      const workerUnquarantineMatch = /^\/api\/workers\/([^/]+)\/unquarantine$/.exec(pathname);
      if (method === 'POST' && workerUnquarantineMatch) {
        const workerId = decodeURIComponent(workerUnquarantineMatch[1]);
        const worker = await this.backend.unquarantineWorker(workerId);
        this.broadcastDashboard({ type: 'worker:updated', worker });
        this.scheduleDispatch();
        this.sendJson(res, 200, { worker });
        return;
      }

      // Tasks
      if (method === 'GET' && pathname === '/api/tasks') {
        const statusParam = reqUrl.searchParams.get('status') || undefined;
        const parentTaskId = reqUrl.searchParams.get('parentTaskId') || undefined;
        const department = reqUrl.searchParams.get('department') || undefined;
        const tasks = await this.backend.listTasks({
          status: statusParam ? TaskStatusSchema.parse(statusParam) : undefined,
          parentTaskId,
          department
        });
        this.sendJson(res, 200, { tasks });
        return;
      }

      if (method === 'POST' && pathname === '/api/tasks') {
        const body = await this.readJsonBody<{
          kind?: TaskRecord['kind'];
          parentTaskId?: string | null;
          title?: string;
          department?: string;
          target?: string;
          minTier?: TaskRecord['minTier'];
          outputKind?: TaskRecord['outputKind'];
          brief?: string;
          brainKeys?: string[];
          contextBundleRef?: string | null;
          allowedPaths?: string[];
          dependsOnTaskIds?: string[];
          leaseTtlSec?: number;
          maxRetries?: number;
          createdBy?: string;
        }>(req);
        if (!body.title || !body.department || !body.target || !body.outputKind || body.brief === undefined) {
          throw new HttpError(400, 'Missing required task fields');
        }
        const task = await this.backend.createTask({
          kind: body.kind,
          parentTaskId: body.parentTaskId,
          title: body.title,
          department: body.department,
          target: body.target,
          minTier: body.minTier,
          outputKind: body.outputKind,
          brief: body.brief,
          brainKeys: body.brainKeys,
          contextBundleRef: body.contextBundleRef,
          allowedPaths: body.allowedPaths,
          dependsOnTaskIds: body.dependsOnTaskIds,
          leaseTtlSec: body.leaseTtlSec,
          maxRetries: body.maxRetries,
          createdBy: body.createdBy
        });
        this.broadcastDashboard({ type: 'task:updated', task });
        if (task.status === 'queued') {
          this.scheduleDispatch();
        }
        this.sendJson(res, 201, { task });
        return;
      }

      const taskContextMatch = /^\/api\/tasks\/([^/]+)\/context$/.exec(pathname);
      if (method === 'GET' && taskContextMatch) {
        const taskId = decodeURIComponent(taskContextMatch[1]);
        const task = await this.backend.getTask(taskId);
        if (!task) throw new HttpError(404, `Task not found: ${taskId}`);
        const bundle = await this.buildContextBundle(task);
        this.sendJson(res, 200, bundle);
        return;
      }

      const taskApproveMatch = /^\/api\/tasks\/([^/]+)\/approve$/.exec(pathname);
      if (method === 'POST' && taskApproveMatch) {
        const taskId = decodeURIComponent(taskApproveMatch[1]);
        const body = await this.readJsonBody<{ approved?: boolean; notes?: string }>(req);
        if (typeof body.approved !== 'boolean') {
          throw new HttpError(400, 'approved boolean is required');
        }
        const resApprove = await this.backend.approveTask(taskId, body.approved, body.notes);
        this.broadcastDashboard({ type: 'task:updated', task: resApprove.task });
        for (const st of resApprove.spawnedSubtasks) {
          this.broadcastDashboard({ type: 'task:updated', task: st });
        }
        for (const bm of resApprove.boardMessages) {
          this.broadcastDashboard({ type: 'board:message', message: bm });
        }
        if (
          resApprove.task.status === 'queued' ||
          resApprove.spawnedSubtasks.some((s) => s.status === 'queued')
        ) {
          this.scheduleDispatch();
        }
        this.sendJson(res, 200, {
          task: resApprove.task,
          spawnedSubtasks: resApprove.spawnedSubtasks
        });
        return;
      }

      const taskDeliverMatch = /^\/api\/tasks\/([^/]+)\/deliver$/.exec(pathname);
      if (method === 'POST' && taskDeliverMatch) {
        const taskId = decodeURIComponent(taskDeliverMatch[1]);
        const body = await this.readJsonBody<{
          workerId?: string;
          deliverable?: unknown;
          deliverableRef?: string;
        }>(req);
        if (!body.workerId) throw new HttpError(400, 'workerId is required');

        let deliverable: Deliverable;
        let ref = body.deliverableRef;
        if (body.deliverable) {
          deliverable = DeliverableSchema.parse(body.deliverable);
          if (!ref) {
            const meta = await this.blobStore.put(
              JSON.stringify(deliverable),
              'application/json'
            );
            this.rememberBlobContentType(meta.ref, meta.contentType);
            ref = meta.ref;
          }
        } else if (ref) {
          const rawBuf = await this.blobStore.get(ref);
          deliverable = DeliverableSchema.parse(JSON.parse(rawBuf.toString('utf8')));
        } else {
          throw new HttpError(400, 'deliverable or deliverableRef is required');
        }

        const result = await this.backend.submitDeliverable(
          taskId,
          body.workerId,
          deliverable,
          ref
        );
        this.broadcastDashboard({ type: 'task:updated', task: result.task });
        this.broadcastDashboard({ type: 'worker:updated', worker: result.worker });
        for (const st of result.spawnedSubtasks) {
          this.broadcastDashboard({ type: 'task:updated', task: st });
        }
        for (const bm of result.boardMessages) {
          this.broadcastDashboard({ type: 'board:message', message: bm });
        }
        this.scheduleDispatch();
        this.sendJson(res, 200, {
          task: result.task,
          worker: result.worker,
          quarantined: result.quarantined,
          spawnedSubtasks: result.spawnedSubtasks,
          escalated: result.escalated
        });
        return;
      }

      const taskFailMatch = /^\/api\/tasks\/([^/]+)\/fail$/.exec(pathname);
      if (method === 'POST' && taskFailMatch) {
        const taskId = decodeURIComponent(taskFailMatch[1]);
        const body = await this.readJsonBody<{ workerId?: string; reason?: string }>(req);
        if (!body.workerId) throw new HttpError(400, 'workerId is required');
        const result = await this.backend.failTask(
          taskId,
          body.workerId,
          body.reason ?? 'Worker reported failure'
        );
        this.broadcastDashboard({ type: 'task:updated', task: result.task });
        this.broadcastDashboard({ type: 'worker:updated', worker: result.worker });
        for (const bm of result.boardMessages) {
          this.broadcastDashboard({ type: 'board:message', message: bm });
        }
        this.scheduleDispatch();
        this.sendJson(res, 200, {
          task: result.task,
          worker: result.worker,
          quarantined: result.quarantined,
          escalated: result.escalated
        });
        return;
      }

      const taskVerifyMatch = /^\/api\/tasks\/([^/]+)\/verify$/.exec(pathname);
      if (method === 'POST' && taskVerifyMatch) {
        const taskId = decodeURIComponent(taskVerifyMatch[1]);
        const body = await this.readJsonBody<{ passed?: boolean; notes?: string }>(req);
        if (typeof body.passed !== 'boolean') {
          throw new HttpError(400, 'passed boolean is required');
        }
        const result = await this.backend.verifyTask(taskId, body.passed, body.notes);
        this.broadcastDashboard({ type: 'task:updated', task: result.task });
        if (result.worker) {
          this.broadcastDashboard({ type: 'worker:updated', worker: result.worker });
        }
        for (const st of result.promotedSubtasks) {
          this.broadcastDashboard({ type: 'task:updated', task: st });
        }
        for (const bm of result.boardMessages) {
          this.broadcastDashboard({ type: 'board:message', message: bm });
        }
        if (result.promotedSubtasks.length > 0) {
          this.scheduleDispatch();
        }
        this.sendJson(res, 200, {
          task: result.task,
          worker: result.worker,
          quarantined: result.quarantined
        });
        return;
      }

      const taskGetMatch = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && taskGetMatch) {
        const taskId = decodeURIComponent(taskGetMatch[1]);
        const task = await this.backend.getTask(taskId);
        if (!task) throw new HttpError(404, `Task not found: ${taskId}`);
        let deliverable: Deliverable | undefined;
        if (task.deliverableRef) {
          try {
            const buf = await this.blobStore.get(task.deliverableRef);
            deliverable = DeliverableSchema.parse(JSON.parse(buf.toString('utf8')));
          } catch {
            // optional
          }
        }
        this.sendJson(res, 200, deliverable ? { task, deliverable } : { task });
        return;
      }

      // Brain
      if (method === 'GET' && pathname === '/api/brain') {
        const docs = await this.backend.listBrainDocs();
        this.sendJson(res, 200, { docs });
        return;
      }

      const brainKeyMatch = /^\/api\/brain\/(.+)$/.exec(pathname);
      if (brainKeyMatch) {
        const key = decodeURIComponent(brainKeyMatch[1]);
        if (method === 'GET') {
          const doc = await this.backend.getBrainDoc(key);
          if (!doc) throw new HttpError(404, `Brain doc not found: ${key}`);
          this.sendJson(res, 200, { doc });
          return;
        }
        if (method === 'PUT') {
          const body = await this.readJsonBody<{ content?: string; updatedBy?: string }>(req);
          if (typeof body.content !== 'string') {
            throw new HttpError(400, 'content string is required');
          }
          const doc = await this.backend.putBrainDoc(key, body.content, body.updatedBy ?? 'cto');
          this.broadcastDashboard({ type: 'brain:updated', doc });
          this.sendJson(res, 200, { doc });
          return;
        }
      }

      // Board
      if (method === 'GET' && pathname === '/api/board') {
        const room = reqUrl.searchParams.get('room') || undefined;
        const limitRaw = reqUrl.searchParams.get('limit');
        const limit = limitRaw ? Number(limitRaw) : undefined;
        const messages = await this.backend.listBoardMessages({ room, limit });
        this.sendJson(res, 200, { messages });
        return;
      }

      if (method === 'POST' && pathname === '/api/board') {
        const body = await this.readJsonBody<{
          room?: string;
          author?: string;
          kind?: 'chat' | 'dispatch' | 'deliverable' | 'verification' | 'escalation' | 'approval';
          body?: string;
          taskId?: string | null;
          deliverableRef?: string | null;
        }>(req);
        if (!body.author || typeof body.body !== 'string') {
          throw new HttpError(400, 'author and body are required');
        }
        const message = await this.backend.postBoardMessage({
          room: body.room,
          author: body.author,
          kind: body.kind,
          body: body.body,
          taskId: body.taskId,
          deliverableRef: body.deliverableRef
        });
        this.broadcastDashboard({ type: 'board:message', message });
        this.sendJson(res, 201, { message });
        return;
      }

      // Blobs
      if (method === 'POST' && pathname === '/api/blobs') {
        const rawBuf = await this.readBodyBuffer(req, 25 * 1024 * 1024);
        const contentType = req.headers['content-type'] || 'application/octet-stream';
        const meta = await this.blobStore.put(rawBuf, contentType);
        this.rememberBlobContentType(meta.ref, meta.contentType);
        this.sendJson(res, 201, meta);
        return;
      }

      const blobGetMatch = /^\/api\/blobs\/(.+)$/.exec(pathname);
      if (method === 'GET' && blobGetMatch) {
        const rawRef = decodeURIComponent(blobGetMatch[1]);
        let normRef: string;
        try {
          normRef = normalizeBlobRef(rawRef);
        } catch {
          throw new HttpError(400, `Invalid blob ref: ${rawRef}`);
        }
        const exists = await this.blobStore.exists(normRef);
        if (!exists) throw new HttpError(404, `Blob not found: ${normRef}`);
        const buf = await this.blobStore.get(normRef);
        let contentType = this.blobContentTypes.get(normRef);
        if (!contentType) {
          const trimmed = buf.toString('utf8').trimStart();
          if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
              JSON.parse(trimmed);
              contentType = 'application/json; charset=utf-8';
            } catch {
              contentType = 'application/octet-stream';
            }
          } else {
            contentType = 'application/octet-stream';
          }
        }
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': String(buf.byteLength),
          'Access-Control-Allow-Origin': '*'
        });
        res.end(buf);
        return;
      }

      // Web-Relay
      if (method === 'GET' && pathname === '/api/relay/pending') {
        const [leasedTasks, workers] = await Promise.all([
          this.backend.listTasks({ status: 'leased' }),
          this.backend.listWorkers()
        ]);
        const workerMap = new Map(workers.map((w) => [w.id, w]));
        const items: Array<{
          task: TaskRecord;
          worker: WorkerProfile;
          compiledPrompt: string;
          contextBundle: ContextBundle;
        }> = [];

        for (const task of leasedTasks) {
          if (!task.assignedWorkerId) continue;
          const worker = workerMap.get(task.assignedWorkerId);
          if (!worker || worker.provider !== 'web-relay') continue;
          const existingResp = await this.backend.getRelayResponse(task.id);
          if (existingResp) continue;

          const contextBundle = await this.buildContextBundle(task);
          const compiledPrompt = compileContextPrompt(task, contextBundle);
          items.push({ task, worker, compiledPrompt, contextBundle });
        }

        this.sendJson(res, 200, { items });
        return;
      }

      if (method === 'POST' && pathname === '/api/relay/submit') {
        const body = await this.readJsonBody(req);
        const parsed = RelaySubmissionSchema.parse(body);
        await this.backend.saveRelayResponse(parsed.taskId, parsed.workerId, parsed.rawText);
        const ws = this.workerSockets.get(parsed.workerId);
        if (ws && ws.readyState === WebSocket.OPEN) {
          this.sendWorkerMsg(ws, {
            type: 'relay:response',
            taskId: parsed.taskId,
            rawText: parsed.rawText
          });
          this.sendJson(res, 200, { ok: true, completedDirectly: false });
          return;
        }

        const [task, worker] = await Promise.all([
          this.backend.getTask(parsed.taskId),
          this.backend.getWorker(parsed.workerId)
        ]);
        if (!task) throw new HttpError(404, `Task not found: ${parsed.taskId}`);
        if (!worker) throw new HttpError(404, `Worker not found: ${parsed.workerId}`);

        const deliverable = parseRawDeliverableText(task, worker, parsed.rawText);
        const meta = await this.blobStore.put(JSON.stringify(deliverable), 'application/json');
        this.rememberBlobContentType(meta.ref, meta.contentType);

        const result = await this.backend.submitDeliverable(
          parsed.taskId,
          parsed.workerId,
          deliverable,
          meta.ref
        );
        this.broadcastDashboard({ type: 'task:updated', task: result.task });
        this.broadcastDashboard({ type: 'worker:updated', worker: result.worker });
        for (const st of result.spawnedSubtasks) {
          this.broadcastDashboard({ type: 'task:updated', task: st });
        }
        for (const bm of result.boardMessages) {
          this.broadcastDashboard({ type: 'board:message', message: bm });
        }
        this.scheduleDispatch();

        this.sendJson(res, 200, {
          ok: true,
          completedDirectly: true,
          deliverableRef: meta.ref,
          result
        });
        return;
      }

      const relayResultMatch = /^\/api\/relay\/result\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && relayResultMatch) {
        const taskId = decodeURIComponent(relayResultMatch[1]);
        const rec = await this.backend.getRelayResponse(taskId);
        if (!rec) {
          this.sendJson(res, 200, { ready: false });
        } else {
          this.sendJson(res, 200, { ready: true, rawText: rec.rawText });
        }
        return;
      }

      // Discovery Engine
      if (method === 'GET' && pathname === '/api/discovery/missions') {
        const missions = this.discovery.listMissions();
        this.sendJson(res, 200, { missions });
        return;
      }

      if (method === 'POST' && pathname === '/api/discovery/missions') {
        const body = await this.readJsonBody<{
          title?: string;
          prompt?: string;
          hypotheses?: Array<string | { statement: string; status?: 'open' | 'supported' | 'refuted' | 'uncertain' }>;
        }>(req);
        if (!body.title || !body.prompt) {
          throw new HttpError(400, 'title and prompt are required');
        }
        const mission = this.discovery.createDiscoveryMission({
          title: body.title,
          prompt: body.prompt,
          hypotheses: body.hypotheses
        });
        this.sendJson(res, 201, { mission });
        return;
      }

      const discStageMatch = /^\/api\/discovery\/missions\/([^/]+)\/stage$/.exec(pathname);
      if (method === 'POST' && discStageMatch) {
        const missionId = decodeURIComponent(discStageMatch[1]);
        const body = await this.readJsonBody<{ stage?: unknown }>(req);
        const stage =
          body.stage !== undefined ? DiscoveryStageSchema.parse(body.stage) : undefined;
        const mission = this.discovery.advanceStage(missionId, stage);
        this.sendJson(res, 200, { mission });
        return;
      }

      const discDocsMatch = /^\/api\/discovery\/missions\/([^/]+)\/docs$/.exec(pathname);
      if (method === 'POST' && discDocsMatch) {
        const missionId = decodeURIComponent(discDocsMatch[1]);
        const body = await this.readJsonBody<{
          title?: string;
          kind?: unknown;
          content?: string;
          pathOrUrl?: string;
          tags?: string[];
        }>(req);
        if (!body.title || !body.kind) {
          throw new HttpError(400, 'title and kind are required');
        }
        const result = this.discovery.ingestKnowledgeDoc(missionId, {
          title: body.title,
          kind: KnowledgeDocKindSchema.parse(body.kind),
          content: body.content,
          pathOrUrl: body.pathOrUrl,
          tags: body.tags
        });
        this.sendJson(res, 201, result);
        return;
      }

      const discEvidencePatchMatch =
        /^\/api\/discovery\/missions\/([^/]+)\/evidence\/([^/]+)$/.exec(pathname);
      if (method === 'PATCH' && discEvidencePatchMatch) {
        const missionId = decodeURIComponent(discEvidencePatchMatch[1]);
        const evidenceId = decodeURIComponent(discEvidencePatchMatch[2]);
        const body = await this.readJsonBody<{
          confidence?: number;
          stance?: unknown;
          verified?: boolean;
          tags?: string[];
          notes?: string;
          contradiction?: boolean;
          contradictsIds?: string[];
          hypothesisId?: string;
          hypothesisStatus?: unknown;
        }>(req);
        const result = this.discovery.crossCheckEvidence(missionId, evidenceId, {
          confidence: body.confidence,
          stance: body.stance !== undefined ? EvidenceStanceSchema.parse(body.stance) : undefined,
          verified: body.verified,
          tags: body.tags,
          notes: body.notes,
          contradiction: body.contradiction,
          contradictsIds: body.contradictsIds,
          hypothesisId: body.hypothesisId,
          hypothesisStatus:
            body.hypothesisStatus !== undefined
              ? HypothesisStatusSchema.parse(body.hypothesisStatus)
              : undefined
        });
        this.sendJson(res, 200, result);
        return;
      }

      const discEvidenceMatch = /^\/api\/discovery\/missions\/([^/]+)\/evidence$/.exec(pathname);
      if (method === 'POST' && discEvidenceMatch) {
        const missionId = decodeURIComponent(discEvidenceMatch[1]);
        const body = await this.readJsonBody<{
          claim?: string;
          source?: string;
          confidence?: number;
          stance?: unknown;
          verified?: boolean;
          tags?: string[];
          contradictsIds?: string[];
          notes?: string;
          hypothesisIds?: string[];
        }>(req);
        if (!body.claim || !body.source || body.stance === undefined) {
          throw new HttpError(400, 'claim, source, and stance are required');
        }
        const result = this.discovery.addEvidence(missionId, {
          claim: body.claim,
          source: body.source,
          confidence: typeof body.confidence === 'number' ? body.confidence : 0.5,
          stance: EvidenceStanceSchema.parse(body.stance),
          verified: body.verified,
          tags: body.tags,
          contradictsIds: body.contradictsIds,
          notes: body.notes,
          hypothesisIds: body.hypothesisIds
        });
        this.sendJson(res, 201, result);
        return;
      }

      const discReportMatch = /^\/api\/discovery\/missions\/([^/]+)\/report$/.exec(pathname);
      if (method === 'POST' && discReportMatch) {
        const missionId = decodeURIComponent(discReportMatch[1]);
        const result = this.discovery.generateReport(missionId);
        this.sendJson(res, 200, result);
        return;
      }

      const discHandoffMatch = /^\/api\/discovery\/missions\/([^/]+)\/handoff$/.exec(pathname);
      if (method === 'POST' && discHandoffMatch) {
        const missionId = decodeURIComponent(discHandoffMatch[1]);
        const result = await this.discovery.handoffToSoftwareSwarm(missionId, async (input) => {
          const depts = await this.backend.listDepartments();
          if (!depts.some((d) => d.name === input.department)) {
            await this.applyWorkflowPack('software-company');
          }
          const task = await this.backend.createTask({
            kind: 'mission',
            title: input.title,
            department: input.department,
            target: input.target,
            outputKind: input.outputKind,
            brief: input.brief,
            brainKeys: input.brainKeys,
            createdBy: 'discovery-engine'
          });
          this.broadcastDashboard({ type: 'task:updated', task });
          if (task.status === 'queued') {
            this.scheduleDispatch();
          }
          return task;
        });
        this.sendJson(res, 200, result);
        return;
      }

      const discGetMatch = /^\/api\/discovery\/missions\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && discGetMatch) {
        const missionId = decodeURIComponent(discGetMatch[1]);
        const mission = this.discovery.getMission(missionId);
        if (!mission) {
          throw new HttpError(404, `Discovery mission not found: ${missionId}`);
        }
        this.sendJson(res, 200, { mission });
        return;
      }

      // One Mind Routes
      if (method === 'GET' && pathname === '/api/onemind/state') {
        const state = await this.oneMind.getState();
        this.sendJson(res, 200, state);
        return;
      }

      if (method === 'GET' && pathname === '/api/onemind/seats') {
        const seats = await this.oneMind.listSeats();
        this.sendJson(res, 200, { seats });
        return;
      }

      if (method === 'POST' && pathname === '/api/onemind/seats') {
        const body = await this.readJsonBody<{
          id?: string;
          provider?: unknown;
          name?: string;
          url?: string;
          capabilities?: unknown;
          source?: unknown;
          status?: unknown;
          tierRank?: number;
          containerId?: string | null;
          workerId?: string | null;
        }>(req);
        if (
          body.capabilities !== undefined &&
          (!Array.isArray(body.capabilities) ||
            !body.capabilities.every((c) => typeof c === 'string'))
        ) {
          throw new HttpError(400, 'capabilities must be an array of strings');
        }
        const provider = SeatProviderSchema.parse(body.provider);
        const source = body.source !== undefined ? SeatSourceSchema.parse(body.source) : undefined;
        const status = body.status !== undefined ? SeatStatusSchema.parse(body.status) : undefined;
        const seat = await this.oneMind.createSeat({
          id: body.id,
          provider,
          name: body.name,
          url: body.url,
          capabilities: body.capabilities as string[] | undefined,
          source,
          status,
          tierRank: body.tierRank,
          containerId: body.containerId,
          workerId: body.workerId
        });
        this.sendJson(res, 201, { seat });
        return;
      }

      if (method === 'POST' && pathname === '/api/onemind/seats/route') {
        const body = await this.readJsonBody<{
          stepLabel?: string;
          requiredCapability?: string;
          role?: string;
          goal?: string;
          pinnedSeatId?: string | null;
        }>(req);
        if (!body.stepLabel || !body.requiredCapability || !body.role) {
          throw new HttpError(400, 'stepLabel, requiredCapability, and role are required');
        }
        const decision = await this.oneMind.routeSeat({
          stepLabel: body.stepLabel,
          requiredCapability: body.requiredCapability,
          role: body.role,
          goal: body.goal,
          pinnedSeatId: body.pinnedSeatId
        });
        this.sendJson(res, 200, { decision });
        return;
      }

      const oneMindSeatReleaseMatch = /^\/api\/onemind\/seats\/([^/]+)\/release$/.exec(pathname);
      if (method === 'POST' && oneMindSeatReleaseMatch) {
        const seatId = decodeURIComponent(oneMindSeatReleaseMatch[1]);
        const seat = await this.oneMind.releaseSeat(seatId);
        this.sendJson(res, 200, { seat });
        return;
      }

      const oneMindSeatCooldownMatch = /^\/api\/onemind\/seats\/([^/]+)\/cooldown$/.exec(pathname);
      if (method === 'POST' && oneMindSeatCooldownMatch) {
        const seatId = decodeURIComponent(oneMindSeatCooldownMatch[1]);
        const body = await this.readJsonBody<{ cooldownSec?: number; reason?: string }>(req);
        const seat = await this.oneMind.cooldownSeat(seatId, body.cooldownSec, body.reason);
        this.sendJson(res, 200, { seat });
        return;
      }

      const oneMindSeatStageMatch = /^\/api\/onemind\/seats\/([^/]+)\/check-stage$/.exec(pathname);
      if (method === 'POST' && oneMindSeatStageMatch) {
        const seatId = decodeURIComponent(oneMindSeatStageMatch[1]);
        const body = await this.readJsonBody<{
          url?: string;
          title?: string;
          bodyText?: string;
          htmlSnippet?: string;
        }>(req);
        const result = await this.oneMind.checkSeatStage(seatId, body);
        this.sendJson(res, 200, result);
        return;
      }

      const oneMindSeatMatch = /^\/api\/onemind\/seats\/([^/]+)$/.exec(pathname);
      if (oneMindSeatMatch && method === 'PATCH') {
        const seatId = decodeURIComponent(oneMindSeatMatch[1]);
        const body = await this.readJsonBody<{
          name?: string;
          status?: unknown;
          capabilities?: unknown;
          cooldownSec?: number;
          livePreview?: string;
          stagedOverlay?: string;
          containerId?: string | null;
          pageSnapshot?: {
            url?: string;
            title?: string;
            bodyText?: string;
            htmlSnippet?: string;
          };
        }>(req);
        if (
          body.capabilities !== undefined &&
          (!Array.isArray(body.capabilities) ||
            !body.capabilities.every((c) => typeof c === 'string'))
        ) {
          throw new HttpError(400, 'capabilities must be an array of strings');
        }
        const seat = await this.oneMind.updateSeat(seatId, {
          name: body.name,
          status: body.status !== undefined ? SeatStatusSchema.parse(body.status) : undefined,
          capabilities: body.capabilities as string[] | undefined,
          cooldownSec: body.cooldownSec,
          livePreview: body.livePreview,
          stagedOverlay: body.stagedOverlay,
          containerId: body.containerId,
          pageSnapshot: body.pageSnapshot
        });
        this.sendJson(res, 200, { seat });
        return;
      }

      if (oneMindSeatMatch && method === 'DELETE') {
        const seatId = decodeURIComponent(oneMindSeatMatch[1]);
        const result = await this.oneMind.deleteSeat(seatId);
        this.sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/onemind/missions') {
        const missions = await this.oneMind.listMissions();
        this.sendJson(res, 200, { missions });
        return;
      }

      if (method === 'POST' && pathname === '/api/onemind/missions') {
        const body = await this.readJsonBody<{ goal?: string; kind?: unknown }>(req);
        if (!body.goal || typeof body.goal !== 'string' || !body.goal.trim()) {
          throw new HttpError(400, 'goal is required');
        }
        const kind = body.kind !== undefined ? OneMindMissionKindSchema.parse(body.kind) : undefined;
        const result = await this.oneMind.createMission({ goal: body.goal, kind });
        this.sendJson(res, 201, result);
        return;
      }

      const oneMindMissionAdvanceMatch = /^\/api\/onemind\/missions\/([^/]+)\/advance$/.exec(
        pathname
      );
      if (method === 'POST' && oneMindMissionAdvanceMatch) {
        const missionId = decodeURIComponent(oneMindMissionAdvanceMatch[1]);
        const result = await this.oneMind.advanceMission(missionId);
        this.sendJson(res, 200, result);
        return;
      }

      const oneMindMissionStreamMatch = /^\/api\/onemind\/missions\/([^/]+)\/stream$/.exec(
        pathname
      );
      if (method === 'POST' && oneMindMissionStreamMatch) {
        const missionId = decodeURIComponent(oneMindMissionStreamMatch[1]);
        const body = await this.readJsonBody<{
          stepId?: string;
          chunk?: string;
          progress?: number;
        }>(req);
        if (!body.stepId || typeof body.chunk !== 'string') {
          throw new HttpError(400, 'stepId and chunk are required');
        }
        const mission = await this.oneMind.streamMissionStep(
          missionId,
          body.stepId,
          body.chunk,
          body.progress
        );
        this.sendJson(res, 200, { mission });
        return;
      }

      const oneMindStepSeatMatch = /^\/api\/onemind\/missions\/([^/]+)\/steps\/([^/]+)\/seat$/.exec(
        pathname
      );
      if (method === 'PATCH' && oneMindStepSeatMatch) {
        const missionId = decodeURIComponent(oneMindStepSeatMatch[1]);
        const stepId = decodeURIComponent(oneMindStepSeatMatch[2]);
        const body = await this.readJsonBody<{ seatId?: string | null }>(req);
        if (body.seatId !== null && typeof body.seatId !== 'string') {
          throw new HttpError(400, 'seatId must be a string or null');
        }
        const mission = await this.oneMind.setStepSeat(missionId, stepId, body.seatId);
        this.sendJson(res, 200, { mission });
        return;
      }

      const oneMindMissionHandoffMatch = /^\/api\/onemind\/missions\/([^/]+)\/handoff$/.exec(
        pathname
      );
      if (method === 'POST' && oneMindMissionHandoffMatch) {
        const missionId = decodeURIComponent(oneMindMissionHandoffMatch[1]);
        const result = await this.oneMind.handoffMission(missionId);
        this.sendJson(res, 200, result);
        return;
      }

      const oneMindMissionSaveKbMatch = /^\/api\/onemind\/missions\/([^/]+)\/save-kb$/.exec(
        pathname
      );
      if (method === 'POST' && oneMindMissionSaveKbMatch) {
        const missionId = decodeURIComponent(oneMindMissionSaveKbMatch[1]);
        const result = await this.oneMind.saveMissionToKb(missionId);
        this.sendJson(res, 200, result);
        return;
      }

      const oneMindMissionGetMatch = /^\/api\/onemind\/missions\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && oneMindMissionGetMatch) {
        const missionId = decodeURIComponent(oneMindMissionGetMatch[1]);
        const mission = await this.oneMind.getMission(missionId);
        if (!mission) {
          throw new HttpError(404, `Mission not found: ${missionId}`);
        }
        this.sendJson(res, 200, { mission });
        return;
      }

      if (method === 'GET' && pathname === '/api/onemind/needs-you') {
        const statusParam = reqUrl.searchParams.get('status') || undefined;
        const status =
          statusParam === 'all'
            ? 'all'
            : statusParam
              ? NeedsYouStatusSchema.parse(statusParam)
              : undefined;
        const items = await this.oneMind.listNeedsYou(status);
        this.sendJson(res, 200, { items });
        return;
      }

      if (method === 'POST' && pathname === '/api/onemind/needs-you') {
        const body = await this.readJsonBody<{
          id?: string;
          kind?: unknown;
          label?: string;
          code?: string | null;
          seatId?: string | null;
          missionId?: string | null;
          stepId?: string | null;
          taskId?: string | null;
          approvalId?: string | null;
          toolName?: string | null;
          toolTier?: unknown;
          toolArgs?: Record<string, unknown> | null;
        }>(req);
        if (!body.label || typeof body.label !== 'string') {
          throw new HttpError(400, 'label is required');
        }
        const kind = NeedsYouKindSchema.parse(body.kind);
        const toolTier =
          body.toolTier !== undefined && body.toolTier !== null
            ? ToolTierSchema.parse(body.toolTier)
            : null;
        const item = await this.oneMind.enqueueNeed({
          id: body.id,
          kind,
          label: body.label,
          code: body.code,
          seatId: body.seatId,
          missionId: body.missionId,
          stepId: body.stepId,
          taskId: body.taskId,
          approvalId: body.approvalId,
          toolName: body.toolName,
          toolTier,
          toolArgs: body.toolArgs
        });
        this.sendJson(res, 201, { item });
        return;
      }

      const oneMindNeedResolveMatch = /^\/api\/onemind\/needs-you\/([^/]+)\/resolve$/.exec(
        pathname
      );
      if (method === 'POST' && oneMindNeedResolveMatch) {
        const needId = decodeURIComponent(oneMindNeedResolveMatch[1]);
        const body = await this.readJsonBody<{ approved?: boolean; note?: string }>(req);
        if (typeof body.approved !== 'boolean') {
          throw new HttpError(400, 'approved boolean is required');
        }
        const result = await this.oneMind.resolveNeedsYou(needId, body.approved, body.note);
        this.sendJson(res, 200, result);
        return;
      }

      // Scoped Local Tool Bridge Routes
      if (method === 'GET' && pathname === '/api/tools/approvals') {
        const statusParam = reqUrl.searchParams.get('status') || undefined;
        let status: ScopedApprovalStatus | undefined;
        if (statusParam) {
          if (statusParam !== 'pending' && statusParam !== 'approved' && statusParam !== 'rejected') {
            throw new HttpError(
              400,
              'Invalid status filter; expected pending, approved, or rejected'
            );
          }
          status = statusParam;
        }
        const approvals = this.toolBridge.listApprovals(status);
        this.sendJson(res, 200, { approvals });
        return;
      }

      if (method === 'POST' && pathname === '/api/tools/invoke') {
        const body = await this.readJsonBody<{
          tool?: string;
          args?: Record<string, unknown>;
          reason?: string;
        }>(req);
        if (!body.tool || typeof body.tool !== 'string') {
          throw new HttpError(400, 'tool string is required');
        }
        const result = await this.oneMind.invokeTool(body.tool, body.args ?? {}, body.reason);
        this.sendJson(res, 200, result);
        return;
      }

      const toolApprovalResolveMatch = /^\/api\/tools\/approvals\/([^/]+)\/resolve$/.exec(
        pathname
      );
      if (method === 'POST' && toolApprovalResolveMatch) {
        const approvalId = decodeURIComponent(toolApprovalResolveMatch[1]);
        const body = await this.readJsonBody<{ approved?: boolean; note?: string }>(req);
        if (typeof body.approved !== 'boolean') {
          throw new HttpError(400, 'approved boolean is required');
        }
        const result = await this.oneMind.resolveToolApproval(approvalId, body.approved, body.note);
        this.sendJson(res, 200, result);
        return;
      }

      throw new HttpError(404, `Route not found: ${method} ${pathname}`);
    } catch (err) {
      if (err instanceof HttpError) {
        this.sendJson(res, err.status, { error: err.message });
        return;
      }
      if (err && typeof err === 'object' && 'name' in err && err.name === 'ZodError') {
        this.sendJson(res, 400, { error: (err as Error).message });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const status = message.includes('not found') ? 404 : 400;
      this.sendJson(res, status, { error: message });
    }
  }

  private serveStaticDashboard(pathname: string, res: ServerResponse): void {
    const indexPath = path.join(this.dashboardDistDir, 'index.html');
    if (!existsSync(indexPath)) {
      this.sendJson(res, 404, {
        error: `Dashboard build not found at ${this.dashboardDistDir}. Run npm run build first.`
      });
      return;
    }

    const cleanRel = pathname.replace(/^\/+/, '');
    const candidate = path.resolve(this.dashboardDistDir, cleanRel || 'index.html');
    const distRootWithSep = `${path.resolve(this.dashboardDistDir)}${path.sep}`;

    let targetFile = indexPath;
    if (
      cleanRel &&
      (candidate === path.resolve(this.dashboardDistDir) || candidate.startsWith(distRootWithSep)) &&
      existsSync(candidate)
    ) {
      try {
        if (lstatSync(candidate).isFile()) {
          targetFile = candidate;
        }
      } catch {
        targetFile = indexPath;
      }
    }

    const ext = path.extname(targetFile).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
    const data = readFileSync(targetFile);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': String(data.byteLength),
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(data);
  }
}
