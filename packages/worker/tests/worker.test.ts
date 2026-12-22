import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import {
  validateDecompositionPlan,
  validatePatchPaths,
  type ContextBundle,
  type OutputKind,
  type TaskRecord,
  type WorkerProfile,
  type WorkerToHubMsg
} from '@self-engine/protocol';
import {
  compilePrompt,
  createAdapterFromFlags,
  GeminiCliAdapter,
  loadAuthData,
  MockAdapter,
  OpenAICompatAdapter,
  parseCliArgs,
  parseDeliverableFromText,
  RateLimitError,
  resolveJoinOptions,
  runCli,
  saveAuthData,
  WebRelayAdapter,
  WorkerRunner
} from '../src/index.js';
import { getAuthFilePath } from '../src/cli.js';

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  const now = new Date().toISOString();
  return {
    id: 'task-1',
    projectId: 'proj-1',
    kind: 'subtask',
    parentTaskId: 'mission-1',
    title: 'Implement health route',
    department: 'backend',
    target: '@role:engineer',
    minTier: 'standard',
    outputKind: 'git_patch',
    brief: 'Add /api/health endpoint returning { ok: true }',
    brainKeys: ['architecture'],
    contextBundleRef: null,
    allowedPaths: ['src/api/**'],
    dependsOnTaskIds: [],
    leaseTtlSec: 120,
    maxRetries: 3,
    status: 'leased',
    assignedWorkerId: 'worker-1',
    leaseExpiresAt: now,
    attemptCount: 1,
    deliverableRef: null,
    verificationNotes: null,
    createdBy: 'cto',
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

function makeWorker(overrides: Partial<WorkerProfile> = {}): WorkerProfile {
  const now = new Date().toISOString();
  return {
    id: 'worker-1',
    projectId: 'proj-1',
    name: 'be-eng-1',
    deviceId: 'test-host',
    ownerLabel: 'tester',
    ownerEmail: null,
    avatarUrl: null,
    department: 'backend',
    roles: ['engineer'],
    tier: 'standard',
    provider: 'mock',
    model: 'default',
    maxContextTokens: 128000,
    status: 'idle',
    activeTaskId: null,
    cooldownUntil: null,
    passCount: 0,
    failCount: 0,
    consecutiveFailures: 0,
    lastHeartbeatAt: now,
    createdAt: now,
    ...overrides
  };
}

function makeBundle(overrides: Partial<ContextBundle> = {}): ContextBundle {
  return {
    taskId: 'task-1',
    department: 'backend',
    departmentOwnedPaths: ['src/api/**'],
    allowedPaths: ['src/api/**'],
    brainDocs: {
      architecture: 'Use strict TypeScript with NodeNext ESM imports.'
    },
    files: {
      'src/api/server.ts': 'export const port = 4040;'
    },
    createdAt: new Date().toISOString(),
    ...overrides
  };
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe('@self-engine/worker prompt-compiler & parser', () => {
  it('compiles zero-trust prompt with scoped brainDocs, files, and output instructions for all outputKinds', () => {
    const bundle = makeBundle();
    const kinds: OutputKind[] = [
      'decomposition_plan',
      'git_patch',
      'spec_doc',
      'review',
      'research_report'
    ];

    for (const outputKind of kinds) {
      const task = makeTask({ outputKind });
      const prompt = compilePrompt(task, bundle);
      expect(prompt).toContain(task.title);
      expect(prompt).toContain(task.brief);
      expect(prompt).toContain('src/api/**');
      expect(prompt).toContain('Brain Doc: architecture');
      expect(prompt).toContain('File: src/api/server.ts');
      expect(prompt).toContain(`Output Kind: ${outputKind}`);
    }
  });

  it('parses decomposition_plan from markdown fenced JSON', () => {
    const task = makeTask({ kind: 'mission', outputKind: 'decomposition_plan' });
    const worker = makeWorker({ roles: ['manager'] });
    const raw = [
      'Here is the plan:',
      '```json',
      JSON.stringify({
        summary: 'Split backend feature',
        subtasks: [
          {
            localId: 's1',
            title: 'Create route',
            target: '@role:engineer',
            minTier: 'standard',
            outputKind: 'git_patch',
            brief: 'Write route handler',
            allowedPaths: ['src/api/**'],
            dependsOn: [],
            files: []
          }
        ]
      }),
      '```'
    ].join('\n');

    const deliverable = parseDeliverableFromText(raw, task, worker);
    expect(deliverable.outputKind).toBe('decomposition_plan');
    expect(deliverable.plan?.subtasks).toHaveLength(1);
    expect(deliverable.summary).toBe('Split backend feature');
  });

  it('parses git_patch from fenced diff and raw diff', () => {
    const task = makeTask({ outputKind: 'git_patch' });
    const worker = makeWorker();
    const fenced = [
      'Summary: Add health endpoint',
      '```diff',
      'diff --git a/src/api/health.ts b/src/api/health.ts',
      '--- a/src/api/health.ts',
      '+++ b/src/api/health.ts',
      '@@ -0,0 +1 @@',
      '+export const ok = true;',
      '```'
    ].join('\n');

    const d1 = parseDeliverableFromText(fenced, task, worker);
    expect(d1.outputKind).toBe('git_patch');
    expect(d1.summary).toBe('Add health endpoint');
    expect(d1.patch).toContain('+++ b/src/api/health.ts');
    expect(validatePatchPaths(d1.patch!, ['src/api/**']).ok).toBe(true);

    const rawDiff = [
      '--- a/src/api/health.ts',
      '+++ b/src/api/health.ts',
      '@@ -1 +1 @@',
      '-export const ok = false;',
      '+export const ok = true;'
    ].join('\n');
    const d2 = parseDeliverableFromText(rawDiff, task, worker);
    expect(d2.patch).toContain('--- a/src/api/health.ts');
  });

  it('parses spec_doc, review, and research_report cleanly', () => {
    const worker = makeWorker();
    for (const outputKind of ['spec_doc', 'review', 'research_report'] as const) {
      const task = makeTask({ outputKind });
      const raw = `\`\`\`markdown\n# Title for ${outputKind}\n\nBody text here.\n\`\`\``;
      const d = parseDeliverableFromText(raw, task, worker);
      expect(d.outputKind).toBe(outputKind);
      expect(d.summary).toBe(`Title for ${outputKind}`);
      expect(d.content).toContain('Body text here.');
    }
  });

  it('rejects empty or invalid outputs', () => {
    const worker = makeWorker();
    expect(() =>
      parseDeliverableFromText('   ', makeTask({ outputKind: 'spec_doc' }), worker)
    ).toThrow();
    expect(() =>
      parseDeliverableFromText('not json', makeTask({ outputKind: 'decomposition_plan' }), worker)
    ).toThrow();
    expect(() =>
      parseDeliverableFromText('just prose no diff', makeTask({ outputKind: 'git_patch' }), worker)
    ).toThrow();
  });
});

describe('@self-engine/worker adapters', () => {
  it('MockAdapter produces valid deliverables for all outputKinds and supports fault injection', async () => {
    const worker = makeWorker();
    const bundle = makeBundle({ departmentOwnedPaths: ['src/api/**'] });
    const adapter = new MockAdapter({ subtasksPerPlan: 3 });

    for (const outputKind of [
      'decomposition_plan',
      'git_patch',
      'spec_doc',
      'review',
      'research_report'
    ] as const) {
      const task = makeTask({ outputKind });
      const prompt = compilePrompt(task, bundle);
      const raw = await adapter.generate(prompt, { task, bundle, worker });
      const deliverable = parseDeliverableFromText(raw, task, worker);
      expect(deliverable.outputKind).toBe(outputKind);
      if (outputKind === 'decomposition_plan') {
        expect(deliverable.plan?.subtasks).toHaveLength(3);
        expect(
          validateDecompositionPlan(deliverable.plan!, bundle.departmentOwnedPaths, 10).ok
        ).toBe(true);
      }
      if (outputKind === 'git_patch') {
        expect(validatePatchPaths(deliverable.patch!, ['src/api/**']).ok).toBe(true);
      }
    }

    const rogueAdapter = new MockAdapter({ roguePaths: ['../secrets/leak.txt'] });
    const rogueRaw = await rogueAdapter.generate('p', {
      task: makeTask({ outputKind: 'git_patch' }),
      bundle,
      worker
    });
    const rogueDeliverable = parseDeliverableFromText(
      rogueRaw,
      makeTask({ outputKind: 'git_patch' }),
      worker
    );
    expect(validatePatchPaths(rogueDeliverable.patch!, ['src/api/**']).ok).toBe(false);
  });

  it('OpenAICompatAdapter handles completions and maps 429 Retry-After to RateLimitError', async () => {
    let mode: 'ok' | '429' | '500' = 'ok';
    let lastAuthHeader: string | undefined;
    let lastModel: string | undefined;

    const server = http.createServer((req, res) => {
      lastAuthHeader = req.headers.authorization;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string };
        lastModel = body.model;
        if (mode === '429') {
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '7' });
          res.end(JSON.stringify({ error: 'too many requests' }));
          return;
        }
        if (mode === '500') {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('internal error');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'Completion response text' } }]
          })
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;

    const adapter = new OpenAICompatAdapter({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'test-key',
      model: 'qwen2.5-coder:7b'
    });

    const out = await adapter.generate('hello');
    expect(out).toBe('Completion response text');
    expect(lastAuthHeader).toBe('Bearer test-key');
    expect(lastModel).toBe('qwen2.5-coder:7b');

    mode = '429';
    let caught: unknown;
    try {
      await adapter.generate('hello');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RateLimitError);
    expect((caught as RateLimitError).retryAfterSec).toBe(7);

    mode = '500';
    await expect(adapter.generate('hello')).rejects.toThrow(/HTTP 500/);
  });

  it('WebRelayAdapter resolves via WS delivery and HTTP polling fallback', async () => {
    const worker = makeWorker({ provider: 'web-relay' });
    const bundle = makeBundle();
    const taskWs = makeTask({ id: 'relay-ws-1', outputKind: 'spec_doc' });

    const wsRelay = new WebRelayAdapter({ timeoutMs: 5000 });
    const pendingWs = wsRelay.generate('prompt', { task: taskWs, bundle, worker });
    setTimeout(() => {
      wsRelay.deliverRelayResponse('relay-ws-1', '# Spec via WS\n\nDone.');
    }, 20);
    await expect(pendingWs).resolves.toBe('# Spec via WS\n\nDone.');

    let pollCount = 0;
    const server = http.createServer((req, res) => {
      if (req.url === '/api/relay/result/relay-http-1') {
        pollCount++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (pollCount >= 2) {
          res.end(JSON.stringify({ ready: true, rawText: '# Spec via HTTP\n\nReady.' }));
        } else {
          res.end(JSON.stringify({ ready: false }));
        }
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;

    const httpRelay = new WebRelayAdapter({
      hubUrl: `http://127.0.0.1:${port}`,
      pollIntervalMs: 25,
      timeoutMs: 5000
    });
    const out = await httpRelay.generate('prompt', {
      task: makeTask({ id: 'relay-http-1', outputKind: 'spec_doc' }),
      bundle,
      worker
    });
    expect(out).toBe('# Spec via HTTP\n\nReady.');
    expect(pollCount).toBeGreaterThanOrEqual(2);
  });

  it('GeminiCliAdapter executes CLI binary and maps 429 stderr to RateLimitError', async () => {
    const okCli = new GeminiCliAdapter({
      bin: process.execPath,
      extraArgs: [
        '-e',
        'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write("CLI:"+d.slice(0,10)));'
      ]
    });
    const out = await okCli.generate('hello-prompt');
    expect(out).toBe('CLI:hello-prom');

    const rateCli = new GeminiCliAdapter({
      bin: process.execPath,
      extraArgs: [
        '-e',
        'process.stderr.write("429 RESOURCE_EXHAUSTED retry-after: 12");process.exit(1);'
      ]
    });
    let err429: unknown;
    try {
      await rateCli.generate('hello');
    } catch (e) {
      err429 = e;
    }
    expect(err429).toBeInstanceOf(RateLimitError);
    expect((err429 as RateLimitError).retryAfterSec).toBe(12);
  });
});

describe('@self-engine/worker WorkerRunner & CLI auth', () => {
  it('enforces zero-trust context fetch, uploads deliverables, handles cooldown, and supports disconnect/reconnect', async () => {
    const requests: string[] = [];
    const authHeaders: Array<string | undefined> = [];
    const hubMessages: WorkerToHubMsg[] = [];
    let activeWs: WsSocket | null = null;
    const uploadedBlobs = new Map<string, string>();
    let blobSeq = 0;

    const server = http.createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      authHeaders.push(req.headers.authorization);

      if (req.method === 'GET' && req.url === '/api/tasks/task-zero/context') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(makeBundle({ taskId: 'task-zero' })));
        return;
      }

      if (req.method === 'POST' && req.url === '/api/blobs') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          blobSeq++;
          const ref = `sha256:${String(blobSeq).padStart(64, '0')}`;
          const payload = Buffer.concat(chunks).toString('utf8');
          uploadedBlobs.set(ref, payload);
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ref, sha256: ref.slice(7), sizeBytes: payload.length, contentType: 'application/json' }));
        });
        return;
      }

      res.writeHead(404).end();
    });

    const wss = new WebSocketServer({ server, path: '/ws' });
    let registerCount = 0;
    wss.on('connection', (ws) => {
      activeWs = ws;
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8')) as WorkerToHubMsg;
        hubMessages.push(msg);
        if (msg.type === 'worker:register') {
          registerCount++;
          const profile = makeWorker({ id: 'w-zero-1', name: msg.name, status: 'idle' });
          ws.send(JSON.stringify({ type: 'registered', worker: profile }));
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () =>
        new Promise((resolve) => {
          for (const client of wss.clients) {
            client.terminate();
          }
          wss.close(() => server.close(() => resolve()));
        })
    );
    const port = (server.address() as AddressInfo).port;

    let injectRateLimit = false;
    let completionResolve: ((ref: string) => void) | undefined;
    let cooldownResolve: ((sec: number) => void) | undefined;

    const runner = new WorkerRunner({
      hubUrl: `http://127.0.0.1:${port}`,
      token: 'secret-worker-token',
      name: 'zero-trust-worker',
      department: 'backend',
      roles: ['engineer'],
      tier: 'standard',
      provider: 'mock',
      heartbeatIntervalMs: 60_000,
      adapter: new MockAdapter({
        onBeforeGenerate: () => {
          if (injectRateLimit) {
            throw new RateLimitError(9, 'upstream 429');
          }
        }
      }),
      onTaskComplete: (_task, ref) => completionResolve?.(ref),
      onCooldown: (_task, sec) => cooldownResolve?.(sec)
    });
    cleanups.push(() => runner.stop());

    const reg = await runner.start();
    expect(reg.id).toBe('w-zero-1');
    expect(runner.isConnected).toBe(true);
    expect(runner.status).toBe('idle');

    const waitFor = async <T>(predicate: () => T | undefined, timeoutMs = 2000): Promise<T> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const value = predicate();
        if (value !== undefined) return value;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out after ${timeoutMs}ms waiting for expected server message`);
    };

    // 1. Dispatch task and verify zero-trust context fetch + blob upload + task:complete
    const completionPromise = new Promise<string>((resolve) => {
      completionResolve = resolve;
    });
    activeWs!.send(JSON.stringify({ type: 'task:dispatch', task: makeTask({ id: 'task-zero' }) }));
    const ref = await completionPromise;
    expect(ref).toContain('sha256:');
    expect(requests).toEqual([
      'GET /api/tasks/task-zero/context',
      'POST /api/blobs'
    ]);
    expect(authHeaders).toEqual([
      'Bearer secret-worker-token',
      'Bearer secret-worker-token'
    ]);
    expect(uploadedBlobs.has(ref)).toBe(true);
    const completeMsg = await waitFor(() => hubMessages.find((m) => m.type === 'task:complete'));
    expect(completeMsg).toBeDefined();

    // 2. Inject 429 RateLimitError and verify worker:cooldown
    injectRateLimit = true;
    const cooldownPromise = new Promise<number>((resolve) => {
      cooldownResolve = resolve;
    });
    activeWs!.send(JSON.stringify({ type: 'task:dispatch', task: makeTask({ id: 'task-zero' }) }));
    const retrySec = await cooldownPromise;
    expect(retrySec).toBe(9);
    expect(runner.status).toBe('cooldown');
    const cooldownMsg = await waitFor(() =>
      hubMessages.find((m) => m.type === 'worker:cooldown' && m.retryAfterSec === 9)
    );
    expect(cooldownMsg).toBeDefined();

    // 3. Simulate disconnect and reconnect
    await runner.simulateDisconnect();
    expect(runner.isConnected).toBe(false);
    expect(runner.status).toBe('offline');

    await runner.reconnect();
    expect(runner.isConnected).toBe(true);
    expect(registerCount).toBe(2);
  });

  it('persists auth credentials with 0600 permissions via login CLI', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'se-worker-auth-'));
    cleanups.push(() => {
      delete process.env.SELF_ENGINE_AUTH_FILE;
      rmSync(tmpDir, { recursive: true, force: true });
    });

    const authFile = path.join(tmpDir, 'auth.json');
    process.env.SELF_ENGINE_AUTH_FILE = authFile;

    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/auth/dev-login') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            token: 'dev-session-token-123',
            user: { id: 'u1', name: 'Alice', email: 'alice@example.com' }
          })
        );
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;

    await runCli(['login', '--hub', `http://127.0.0.1:${port}`, '--name', 'Alice']);

    const loaded = loadAuthData(authFile);
    expect(loaded).toEqual({
      hubUrl: `http://127.0.0.1:${port}`,
      token: 'dev-session-token-123',
      user: { id: 'u1', name: 'Alice', email: 'alice@example.com' }
    });

    const mode = statSync(authFile).mode & 0o777;
    expect(mode).toBe(0o600);

    // Also test saveAuthData explicitly overwrites permissions safely
    chmodSync(authFile, 0o644);
    saveAuthData(loaded!, authFile);
    expect(statSync(authFile).mode & 0o777).toBe(0o600);
  });

  it('preserves adapter env/default models when --model is omitted from join flags', async () => {
    const prevOpenAiModel = process.env.OPENAI_MODEL;
    const prevGeminiModel = process.env.GEMINI_MODEL;
    cleanups.push(() => {
      if (prevOpenAiModel === undefined) delete process.env.OPENAI_MODEL;
      else process.env.OPENAI_MODEL = prevOpenAiModel;
      if (prevGeminiModel === undefined) delete process.env.GEMINI_MODEL;
      else process.env.GEMINI_MODEL = prevGeminiModel;
    });

    process.env.OPENAI_MODEL = 'qwen2.5-coder:32b';
    process.env.GEMINI_MODEL = 'gemini-2.5-pro';

    const { flags } = parseCliArgs(['join', '--adapter', 'openai-compat', '--department', 'backend']);
    const opts = resolveJoinOptions(flags);
    expect(opts.explicitModel).toBeUndefined();
    expect(opts.model).toBe('default');

    let observedModel: string | undefined;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string };
        observedModel = body.model;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;

    const openaiAdapter = createAdapterFromFlags('openai-compat', {
      model: opts.explicitModel,
      baseUrl: `http://127.0.0.1:${port}/v1`
    });
    await openaiAdapter.generate('ping', {
      task: makeTask(),
      bundle: makeBundle(),
      worker: makeWorker({ model: 'default' })
    });
    expect(observedModel).toBe('qwen2.5-coder:32b');
  });

  it('ignores stale socket close events after reconnect without clobbering active connection', async () => {
    const server = http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    const rawSockets: Socket[] = [];
    let heartbeats = 0;

    server.on('upgrade', (req, socket, head) => {
      const tcpSocket = socket as Socket;
      rawSockets.push(tcpSocket);
      wss.handleUpgrade(req, tcpSocket, head, (ws) => {
        ws.on('message', (data) => {
          const msg = JSON.parse(data.toString('utf8')) as WorkerToHubMsg;
          if (msg.type === 'worker:register') {
            ws.send(
              JSON.stringify({
                type: 'registered',
                worker: makeWorker({ id: 'w-stale-1', name: msg.name, status: 'idle' })
              })
            );
          } else if (msg.type === 'worker:heartbeat') {
            heartbeats++;
          }
        });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () =>
        new Promise((resolve) => {
          for (const client of wss.clients) client.terminate();
          for (const sock of rawSockets) sock.destroy();
          wss.close(() => server.close(() => resolve()));
        })
    );
    const port = (server.address() as AddressInfo).port;

    let disconnectEvents = 0;
    const runner = new WorkerRunner({
      hubUrl: `http://127.0.0.1:${port}`,
      name: 'stale-socket-worker',
      department: 'backend',
      roles: ['engineer'],
      adapter: new MockAdapter(),
      heartbeatIntervalMs: 30,
      onDisconnect: () => {
        disconnectEvents++;
      }
    });
    cleanups.push(() => runner.stop());

    await runner.start();
    expect(runner.isConnected).toBe(true);
    expect(rawSockets).toHaveLength(1);

    // Pause first socket on server so closeSocket() hits its 500ms fallback and socket1 stays open
    // until after socket2 connects and registers.
    rawSockets[0].pause();
    await runner.reconnect();
    expect(runner.isConnected).toBe(true);
    expect(runner.status).toBe('idle');
    expect(rawSockets).toHaveLength(2);

    // Now force the stale first socket to close while the second socket is active.
    rawSockets[0].destroy();
    await new Promise((r) => setTimeout(r, 80));

    expect(runner.isConnected).toBe(true);
    expect(runner.status).toBe('idle');
    expect(disconnectEvents).toBe(0);

    const beatsBefore = heartbeats;
    await new Promise((r) => setTimeout(r, 80));
    expect(heartbeats).toBeGreaterThan(beatsBefore);
  });

  it('parses markdown diffs with nested code fences and skips non-plan JSON blocks', () => {
    const worker = makeWorker({ roles: ['manager', 'engineer'] });

    const markdownDiff = [
      'Summary: Update README with code example',
      '```diff',
      'diff --git a/src/api/README.md b/src/api/README.md',
      '--- a/src/api/README.md',
      '+++ b/src/api/README.md',
      '@@ -1,2 +1,6 @@',
      ' # API Docs',
      '+```ts',
      '+export const example = true;',
      '+```',
      '+Done.',
      '```'
    ].join('\n');

    const patchDeliverable = parseDeliverableFromText(
      markdownDiff,
      makeTask({ outputKind: 'git_patch' }),
      worker
    );
    expect(patchDeliverable.patch).toContain('+export const example = true;');
    expect(patchDeliverable.patch).toContain('+Done.');
    expect(validatePatchPaths(patchDeliverable.patch!, ['src/api/**']).ok).toBe(true);

    const multiJson = [
      'Example config snippet:',
      '```json',
      '{ "service": "hub", "port": 4040 }',
      '```',
      '',
      'Actual decomposition plan:',
      '```json',
      JSON.stringify({
        summary: 'Valid plan after example block',
        subtasks: [
          {
            localId: 's1',
            title: 'Implement endpoint',
            target: '@role:engineer',
            minTier: 'standard',
            outputKind: 'git_patch',
            brief: 'Write handler',
            allowedPaths: ['src/api/**'],
            dependsOn: [],
            files: []
          }
        ]
      }),
      '```'
    ].join('\n');

    const planDeliverable = parseDeliverableFromText(
      multiJson,
      makeTask({ kind: 'mission', outputKind: 'decomposition_plan' }),
      worker
    );
    expect(planDeliverable.plan?.summary).toBe('Valid plan after example block');
    expect(planDeliverable.plan?.subtasks).toHaveLength(1);
  });

  it('isolates --profile credentials at ~/.self-engine/profiles/<name>.json with 0600 perms and keeps legacy auth.json fallback', async () => {
    const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'se-profiles-'));
    const prevHome = process.env.HOME;
    const prevAuthFile = process.env.SELF_ENGINE_AUTH_FILE;
    process.env.HOME = tmpHome;
    delete process.env.SELF_ENGINE_AUTH_FILE;
    cleanups.push(() => {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevAuthFile === undefined) delete process.env.SELF_ENGINE_AUTH_FILE;
      else process.env.SELF_ENGINE_AUTH_FILE = prevAuthFile;
      rmSync(tmpHome, { recursive: true, force: true });
    });

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/api/auth/dev-login') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            name: string;
            email?: string;
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              token: `tok-${body.name}`,
              user: { name: body.name, email: body.email ?? null }
            })
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const hubUrl = `http://127.0.0.1:${port}`;

    await runCli([
      'login',
      '--profile',
      'work.alice',
      '--hub',
      hubUrl,
      '--name',
      'Alice',
      '--email',
      'alice@example.com'
    ]);
    await runCli([
      'login',
      '--profile',
      'personal_bob',
      '--hub',
      hubUrl,
      '--name',
      'Bob'
    ]);

    const alicePath = path.join(tmpHome, '.self-engine', 'profiles', 'work.alice.json');
    const bobPath = path.join(tmpHome, '.self-engine', 'profiles', 'personal_bob.json');
    expect(statSync(alicePath).mode & 0o777).toBe(0o600);
    expect(statSync(bobPath).mode & 0o777).toBe(0o600);

    const aliceJoin = resolveJoinOptions(parseCliArgs(['join', '--profile', 'work.alice']).flags);
    expect(aliceJoin.token).toBe('tok-Alice');
    expect(aliceJoin.saved?.user.email).toBe('alice@example.com');

    const bobJoin = resolveJoinOptions(parseCliArgs(['join', '--profile', 'personal_bob']).flags);
    expect(bobJoin.token).toBe('tok-Bob');
    expect(bobJoin.saved?.user.name).toBe('Bob');

    // Legacy auth.json fallback when --profile is omitted
    const legacyPath = getAuthFilePath();
    expect(legacyPath).toBe(path.join(tmpHome, '.self-engine', 'auth.json'));
    saveAuthData(
      { hubUrl, token: 'tok-legacy', user: { name: 'LegacyUser', email: null } },
      legacyPath
    );
    const legacyJoin = resolveJoinOptions(parseCliArgs(['join']).flags);
    expect(legacyJoin.token).toBe('tok-legacy');
    expect(legacyJoin.saved?.user.name).toBe('LegacyUser');

    // profiles command lists saved profiles
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
    try {
      await runCli(['profiles']);
    } finally {
      console.log = origLog;
    }
    const output = logs.join('\n');
    expect(output).toContain('work.alice');
    expect(output).toContain('Alice <alice@example.com>');
    expect(output).toContain('personal_bob');
    expect(output).toContain(hubUrl);
  });

  it('rejects invalid profile names on login and join', async () => {
    for (const bad of ['../evil', 'bad/name', 'has space', '..', '.']) {
      await expect(runCli(['login', '--profile', bad, '--token', 't'])).rejects.toThrow(
        /Invalid profile name/
      );
      expect(() => resolveJoinOptions(parseCliArgs(['join', '--profile', bad]).flags)).toThrow(
        /Invalid profile name/
      );
    }
    await expect(runCli(['login', '--profile'])).rejects.toThrow(/Invalid --profile flag/);
  });

  it('prints ready-to-paste Antigravity mcp-config JSON snippet', async () => {
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
    try {
      await runCli([
        'mcp-config',
        '--hub',
        'https://hub.example.com/',
        '--token',
        'cto-secret-123',
        '--repo',
        '/tmp/my-repo'
      ]);
    } finally {
      console.log = origLog;
    }

    const parsed = JSON.parse(logs.join('\n')) as {
      mcpServers: {
        'self-engine': {
          command: string;
          args: string[];
          env: Record<string, string>;
        };
      };
    };
    const entry = parsed.mcpServers['self-engine'];
    expect(entry.command).toBe('node');
    expect(entry.args[0].replace(/\\/g, '/')).toMatch(/packages\/mcp-server\/dist\/index\.js$/);
    expect(entry.env.SELF_ENGINE_HUB_URL).toBe('https://hub.example.com');
    expect(entry.env.SELF_ENGINE_COORDINATOR_TOKEN).toBe('cto-secret-123');
    expect(entry.env.SELF_ENGINE_REPO_ROOT).toBe(path.resolve('/tmp/my-repo'));
  });

  it('executes full worker lifecycle over HTTPS polling transport (transport: http)', async () => {
    const task = makeTask({ id: 'http-task-1', outputKind: 'git_patch' });
    const bundle = makeBundle({ taskId: task.id });
    let registeredPayload: Record<string, unknown> | null = null;
    let claimCount = 0;
    let heartbeatCount = 0;
    let completedBody: { taskId?: string; deliverableRef?: string; summary?: string } | null = null;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

        if (req.method === 'POST' && req.url === '/api/workers/register') {
          registeredPayload = body;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              worker: makeWorker({ id: 'w-http-1', name: String(body.name ?? 'http-worker') })
            })
          );
          return;
        }
        if (req.method === 'POST' && req.url === '/api/workers/w-http-1/claim') {
          claimCount++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ task: claimCount === 1 ? task : null }));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/workers/w-http-1/heartbeat') {
          heartbeatCount++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ worker: makeWorker({ id: 'w-http-1' }) }));
          return;
        }
        if (req.method === 'GET' && req.url === `/api/tasks/${task.id}/context`) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(bundle));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/blobs') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ref: 'sha256:http-blob-1' }));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/workers/w-http-1/complete') {
          completedBody = body as { taskId?: string; deliverableRef?: string; summary?: string };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;

    const joinOpts = resolveJoinOptions(
      parseCliArgs(['join', '--transport', 'http', '--poll-ms', '40']).flags
    );
    expect(joinOpts.transport).toBe('http');
    expect(joinOpts.pollIntervalMs).toBe(40);

    let completedRef: string | null = null;
    const runner = new WorkerRunner({
      hubUrl: `http://127.0.0.1:${port}`,
      name: 'http-worker-1',
      department: 'backend',
      roles: ['engineer'],
      adapter: new MockAdapter(),
      transport: 'http',
      pollIntervalMs: 30,
      heartbeatIntervalMs: 40,
      onTaskComplete: (_t, ref) => {
        completedRef = ref;
      }
    });
    cleanups.push(() => runner.stop());

    const worker = await runner.start();
    expect(worker.id).toBe('w-http-1');
    expect(runner.transportMode).toBe('http');
    expect(runner.isConnected).toBe(true);
    expect(registeredPayload?.['name']).toBe('http-worker-1');

    const deadline = Date.now() + 2000;
    while ((!completedBody || heartbeatCount === 0) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(completedRef).toBe('sha256:http-blob-1');
    expect(completedBody?.taskId).toBe(task.id);
    expect(completedBody?.deliverableRef).toBe('sha256:http-blob-1');
    expect(heartbeatCount).toBeGreaterThanOrEqual(1);
    expect(claimCount).toBeGreaterThanOrEqual(1);
  });

  it('auto-falls back from WS to HTTPS polling when server rejects /ws upgrades', async () => {
    const task = makeTask({ id: 'fallback-task-1', outputKind: 'spec_doc' });
    const bundle = makeBundle({ taskId: task.id });
    let wsUpgradeAttempts = 0;
    let claimedOnce = false;
    let completedTaskId: string | null = null;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

        if (req.method === 'POST' && req.url === '/api/workers/register') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ worker: makeWorker({ id: 'w-fallback-1' }) }));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/workers/w-fallback-1/claim') {
          const nextTask = claimedOnce ? null : task;
          claimedOnce = true;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ task: nextTask }));
          return;
        }
        if (req.method === 'GET' && req.url === `/api/tasks/${task.id}/context`) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(bundle));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/blobs') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ref: 'sha256:fallback-blob' }));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/workers/w-fallback-1/complete') {
          completedTaskId = String(body.taskId ?? '');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404);
        res.end('Not found');
      });
    });

    server.on('upgrade', (_req, socket) => {
      wsUpgradeAttempts++;
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;

    const runner = new WorkerRunner({
      hubUrl: `http://127.0.0.1:${port}`,
      name: 'auto-fallback-worker',
      department: 'backend',
      roles: ['engineer'],
      adapter: new MockAdapter(),
      transport: 'auto',
      pollIntervalMs: 30,
      heartbeatIntervalMs: 5000
    });
    cleanups.push(() => runner.stop());

    const worker = await runner.start();
    expect(wsUpgradeAttempts).toBeGreaterThanOrEqual(1);
    expect(worker.id).toBe('w-fallback-1');
    expect(runner.transportMode).toBe('http');
    expect(runner.isConnected).toBe(true);

    const deadline = Date.now() + 2000;
    while (!completedTaskId && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(completedTaskId).toBe(task.id);
  });
});
