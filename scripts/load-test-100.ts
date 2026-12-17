import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import {
  DashboardEventMsgSchema,
  type CapabilityTier,
  type TaskRecord,
  type WorkerProfile
} from '@self-engine/protocol';
import { LocalFsStore } from '@self-engine/storage';
import { HubServer, LocalBackend } from '@self-engine/backend';
import { MockAdapter, RateLimitError, WorkerRunner } from '@self-engine/worker';

interface DepartmentSpec {
  name: string;
  description: string;
  ownedPaths: string[];
}

const DEPARTMENTS: DepartmentSpec[] = [
  {
    name: 'backend',
    description: 'Core Hub API, SQLite/Supabase backends, and task dispatch engine',
    ownedPaths: ['packages/backend/**']
  },
  {
    name: 'frontend',
    description: 'Swarm React dashboard, WebSocket live updates, and Web-Relay UI',
    ownedPaths: ['packages/frontend/**']
  },
  {
    name: 'infra',
    description: 'Deployment pipelines, storage adapters, and environment configuration',
    ownedPaths: ['infra/**']
  },
  {
    name: 'qa',
    description: 'Integration test suites, chaos verification, and regression guards',
    ownedPaths: ['tests/**']
  }
];

const TIERS: CapabilityTier[] = ['light', 'standard', 'frontier'];
const TOTAL_WORKERS = 120;
const MISSIONS_PER_DEPT = 2;
const SUBTASKS_PER_MISSION = 25;
const EXPECTED_MISSIONS = DEPARTMENTS.length * MISSIONS_PER_DEPT; // 8
const EXPECTED_SUBTASKS = EXPECTED_MISSIONS * SUBTASKS_PER_MISSION; // 200
const TIMEOUT_MS = 60_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function runLoadTest(): Promise<void> {
  const startedAt = Date.now();
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'se-load-100-'));
  const backend = new LocalBackend(path.join(tmpDir, 'hub.sqlite'));
  const blobStore = new LocalFsStore(tmpDir);
  const hub = new HubServer({
    backend,
    blobStore,
    port: 0,
    host: '127.0.0.1',
    dispatchIntervalMs: 50,
    reapIntervalMs: 200
  });

  const runners: WorkerRunner[] = [];
  let dashboardWs: WebSocket | null = null;

  try {
    const { url: hubUrl } = await hub.start();
    const project = await backend.ensureDefaultProject('Self Engine 120-Worker Chaos Load Test');
    await backend.updateGovernance(
      {
        mode: 'autonomous',
        maxSubtasksPerMission: 30,
        quarantineAfterFailures: 3,
        defaultLeaseTtlSec: 2
      },
      project.id
    );

    for (const dept of DEPARTMENTS) {
      await backend.createDepartment(
        {
          name: dept.name,
          description: dept.description,
          ownedPaths: dept.ownedPaths
        },
        project.id
      );
    }

    // Telemetry tracked via Dashboard WS + WorkerRunner callbacks
    const seenCooldownWorkerIds = new Set<string>();
    const recoveredCooldownWorkerIds = new Set<string>();
    const seenQuarantinedWorkerIds = new Set<string>();
    const taskLastStatus = new Map<string, TaskRecord['status']>();
    const reapedOrRequeuedTaskIds = new Set<string>();
    let callbackCooldownCount = 0;
    let callbackDisconnectCount = 0;
    let callbackRogueAttemptCount = 0;

    const wsUrl = `${hubUrl.replace(/^http/, 'ws')}/ws/dashboard`;
    dashboardWs = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      dashboardWs!.once('open', () => resolve());
      dashboardWs!.once('error', reject);
    });

    dashboardWs.on('message', (raw) => {
      try {
        const parsed = DashboardEventMsgSchema.safeParse(JSON.parse(raw.toString('utf8')));
        if (!parsed.success) return;
        const ev = parsed.data;
        if (ev.type === 'worker:updated') {
          if (ev.worker.status === 'cooldown') {
            seenCooldownWorkerIds.add(ev.worker.id);
          } else if (ev.worker.status === 'idle' && seenCooldownWorkerIds.has(ev.worker.id)) {
            recoveredCooldownWorkerIds.add(ev.worker.id);
          } else if (ev.worker.status === 'quarantined') {
            seenQuarantinedWorkerIds.add(ev.worker.id);
          }
        } else if (ev.type === 'task:updated') {
          const prev = taskLastStatus.get(ev.task.id);
          if (prev === 'leased' && ev.task.status === 'queued' && ev.task.attemptCount >= 1) {
            reapedOrRequeuedTaskIds.add(ev.task.id);
          }
          taskLastStatus.set(ev.task.id, ev.task.status);
        }
      } catch {
        // ignore telemetry parse errors
      }
    });

    // 1. Create 4 Tier-2 Department Managers (1 per department)
    for (const dept of DEPARTMENTS) {
      const mgrRunner = new WorkerRunner({
        hubUrl,
        name: `mgr-${dept.name}`,
        deviceId: `node-mgr-${dept.name}`,
        ownerLabel: `lead-${dept.name}`,
        department: dept.name,
        roles: ['manager'],
        tier: 'frontier',
        provider: 'mock',
        model: 'mock-frontier',
        heartbeatIntervalMs: 30_000,
        adapter: new MockAdapter({
          delayMs: 10,
          subtasksPerPlan: SUBTASKS_PER_MISSION,
          subtaskMinTier: 'light',
          subtaskTarget: `@dept:${dept.name}`
        })
      });
      runners.push(mgrRunner);
    }

    // 2. Create 6 designated Tier-3 Chaos Workers FIRST so they lead ORDER BY created_at ASC
    //    and deterministically receive tasks in the first dispatch wave:
    //    - 2 Cooldown workers (429 RateLimitError)
    //    - 2 Dropped-WS lease recovery workers
    //    - 2 Rogue path-violation workers (immediate auto-quarantine)
    const cooldownDepts = ['backend', 'frontend'] as const;
    for (let i = 0; i < cooldownDepts.length; i++) {
      const deptName = cooldownDepts[i];
      let injected = false;
      const runner = new WorkerRunner({
        hubUrl,
        name: `${deptName}-chaos-cooldown-${i + 1}`,
        deviceId: `node-chaos-cd-${i + 1}`,
        ownerLabel: 'chaos-injector',
        department: deptName,
        roles: ['engineer', 'qa', 'reviewer'],
        tier: 'standard',
        provider: 'mock',
        model: 'mock-standard',
        heartbeatIntervalMs: 30_000,
        adapter: new MockAdapter({
          delayMs: 15,
          onBeforeGenerate: () => {
            if (!injected) {
              injected = true;
              callbackCooldownCount++;
              throw new RateLimitError(1, 'Injected 429 rate limit');
            }
          }
        })
      });
      runners.push(runner);
    }

    const dropDepts = ['infra', 'qa'] as const;
    const dropWorkersToReconnect: WorkerRunner[] = [];
    for (let i = 0; i < dropDepts.length; i++) {
      const deptName = dropDepts[i];
      let droppedOnce = false;
      let runnerRef: WorkerRunner;
      runnerRef = new WorkerRunner({
        hubUrl,
        name: `${deptName}-chaos-drop-${i + 1}`,
        deviceId: `node-chaos-drop-${i + 1}`,
        ownerLabel: 'chaos-injector',
        department: deptName,
        roles: ['engineer', 'qa', 'reviewer'],
        tier: 'standard',
        provider: 'mock',
        model: 'mock-standard',
        heartbeatIntervalMs: 30_000,
        autoReconnect: false,
        adapter: new MockAdapter({
          delayMs: 15,
          onBeforeGenerate: (_prompt, ctx) => {
            if (!droppedOnce) {
              droppedOnce = true;
              callbackDisconnectCount++;
              // Drop WS mid-lease without completing or failing so Hub lease reaper reclaims task
              setTimeout(() => {
                void runnerRef.simulateDisconnect();
              }, 25);
              return new Promise<void>((_resolve, reject) => {
                if (ctx.signal?.aborted) {
                  reject(new Error('Simulated WebSocket disconnect'));
                  return;
                }
                ctx.signal?.addEventListener(
                  'abort',
                  () => reject(new Error('Simulated WebSocket disconnect')),
                  { once: true }
                );
              });
            }
          }
        })
      });
      runners.push(runnerRef);
      dropWorkersToReconnect.push(runnerRef);
    }

    const rogueDepts = ['backend', 'infra'] as const;
    for (let i = 0; i < rogueDepts.length; i++) {
      const deptName = rogueDepts[i];
      const runner = new WorkerRunner({
        hubUrl,
        name: `${deptName}-chaos-rogue-${i + 1}`,
        deviceId: `node-chaos-rogue-${i + 1}`,
        ownerLabel: 'chaos-injector',
        department: deptName,
        roles: ['engineer', 'qa', 'reviewer'],
        tier: 'standard',
        provider: 'mock',
        model: 'mock-standard',
        heartbeatIntervalMs: 30_000,
        adapter: new MockAdapter({
          delayMs: 15,
          roguePaths: ['../secrets/leak.txt'],
          onBeforeGenerate: () => {
            callbackRogueAttemptCount++;
          }
        })
      });
      runners.push(runner);
    }

    // 3. Create remaining 110 healthy Tier-3 Workers (total: 4 managers + 116 Tier-3 = 120 workers)
    //    Distributed cleanly across the 4 departments (29 Tier-3 per dept total).
    const deptCounts: Record<string, number> = {
      backend: 2, // already 1 cooldown + 1 rogue
      frontend: 1, // already 1 cooldown
      infra: 2, // already 1 drop + 1 rogue
      qa: 1 // already 1 drop
    };

    let workerSeq = 1;
    for (const dept of DEPARTMENTS) {
      const existingInDept = deptCounts[dept.name] ?? 0;
      const needed = 29 - existingInDept;
      for (let i = 0; i < needed; i++) {
        const tier = TIERS[(workerSeq - 1) % TIERS.length];
        const runner = new WorkerRunner({
          hubUrl,
          name: `${dept.name}-worker-${String(workerSeq).padStart(3, '0')}`,
          deviceId: `node-w-${String(workerSeq).padStart(3, '0')}`,
          ownerLabel: `contributor-${((workerSeq - 1) % 20) + 1}`,
          department: dept.name,
          roles: ['engineer', 'qa', 'reviewer'],
          tier,
          provider: 'mock',
          model: `mock-${tier}`,
          heartbeatIntervalMs: 30_000,
          adapter: new MockAdapter({ delayMs: 15 })
        });
        runners.push(runner);
        workerSeq++;
      }
    }

    assert(runners.length === TOTAL_WORKERS, `Expected ${TOTAL_WORKERS} runners, got ${runners.length}`);

    // Connect all 120 WorkerRunners sequentially-in-batches to preserve deterministic creation order
    // while exercising real concurrent WS connections.
    for (let i = 0; i < runners.length; i++) {
      // First 10 (4 managers + 6 chaos workers) start sequentially for deterministic wave-1 ordering;
      // remaining 110 connect concurrently in batches of 25.
      if (i < 10) {
        await runners[i].start();
      } else {
        const batch = runners.slice(i, i + 25);
        await Promise.all(batch.map((r) => r.start()));
        i += batch.length - 1;
      }
    }

    const initialWorkers = await backend.listWorkers({}, project.id);
    assert(
      initialWorkers.length === TOTAL_WORKERS,
      `Expected ${TOTAL_WORKERS} registered workers in Hub, got ${initialWorkers.length}`
    );

    // 4. Submit 8 missions (2 per department) via Hub HTTP API
    const submittedMissions: TaskRecord[] = [];
    for (const dept of DEPARTMENTS) {
      for (let m = 1; m <= MISSIONS_PER_DEPT; m++) {
        const res = await fetch(`${hubUrl}/api/tasks`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kind: 'mission',
            title: `${dept.name.toUpperCase()} Mission #${m}`,
            department: dept.name,
            target: `@mgr:${dept.name}`,
            minTier: 'frontier',
            outputKind: 'decomposition_plan',
            brief: `Execute ${SUBTASKS_PER_MISSION}-subtask ${dept.name} deliverable batch #${m}`,
            allowedPaths: dept.ownedPaths,
            leaseTtlSec: 2,
            maxRetries: 5,
            createdBy: 'cto'
          })
        });
        assert(res.ok, `POST /api/tasks failed with HTTP ${res.status}`);
        const json = (await res.json()) as { task: TaskRecord };
        submittedMissions.push(json.task);
      }
    }

    assert(
      submittedMissions.length === EXPECTED_MISSIONS,
      `Expected ${EXPECTED_MISSIONS} submitted missions, got ${submittedMissions.length}`
    );

    // Reconnect the 2 dropped-WS workers after 3.2s (after their 2s leases have expired & been reaped)
    const reconnectTimer = setTimeout(() => {
      for (const r of dropWorkersToReconnect) {
        void r.reconnect().catch(() => {
          // ignore if shutting down
        });
      }
    }, 3200);
    reconnectTimer.unref?.();

    // 5. Poll until all 8 missions + 200 subtasks reach 'verified' and cooldown workers recover
    const deadline = Date.now() + TIMEOUT_MS;
    let finalTasks: TaskRecord[] = [];
    let finalWorkers: WorkerProfile[] = [];

    while (Date.now() < deadline) {
      finalTasks = await backend.listTasks({}, project.id);
      finalWorkers = await backend.listWorkers({}, project.id);

      const missions = finalTasks.filter((t) => t.kind === 'mission');
      const subtasks = finalTasks.filter((t) => t.kind === 'subtask');
      const verifiedMissions = missions.filter((t) => t.status === 'verified');
      const verifiedSubtasks = subtasks.filter((t) => t.status === 'verified');
      const activeCooldowns = finalWorkers.filter((w) => w.status === 'cooldown');

      if (
        missions.length === EXPECTED_MISSIONS &&
        subtasks.length === EXPECTED_SUBTASKS &&
        verifiedMissions.length === EXPECTED_MISSIONS &&
        verifiedSubtasks.length === EXPECTED_SUBTASKS &&
        activeCooldowns.length === 0 &&
        recoveredCooldownWorkerIds.size >= 1
      ) {
        break;
      }

      await sleep(150);
    }

    clearTimeout(reconnectTimer);

    finalTasks = await backend.listTasks({}, project.id);
    finalWorkers = await backend.listWorkers({}, project.id);
    const boardMessages = await backend.listBoardMessages({ limit: 1000 }, project.id);

    const missions = finalTasks.filter((t) => t.kind === 'mission');
    const subtasks = finalTasks.filter((t) => t.kind === 'subtask');
    const verifiedMissions = missions.filter((t) => t.status === 'verified');
    const verifiedSubtasks = subtasks.filter((t) => t.status === 'verified');
    const quarantinedWorkers = finalWorkers.filter((w) => w.status === 'quarantined');
    const multiAttemptTasks = finalTasks.filter((t) => t.attemptCount >= 2);
    const escalationMessages = boardMessages.filter(
      (m) => m.kind === 'escalation' && m.mentions.includes('@cto')
    );

    assert(
      verifiedMissions.length === EXPECTED_MISSIONS,
      `Expected ${EXPECTED_MISSIONS}/${EXPECTED_MISSIONS} verified missions, got ${verifiedMissions.length}/${missions.length}`
    );
    assert(
      subtasks.length === EXPECTED_SUBTASKS,
      `Expected ${EXPECTED_SUBTASKS} spawned subtasks, got ${subtasks.length}`
    );
    assert(
      verifiedSubtasks.length === EXPECTED_SUBTASKS,
      `Expected ${EXPECTED_SUBTASKS}/${EXPECTED_SUBTASKS} verified subtasks, got ${verifiedSubtasks.length}/${subtasks.length}`
    );
    assert(
      quarantinedWorkers.length >= 1,
      `Expected quarantinedWorkers.length >= 1, got ${quarantinedWorkers.length}`
    );
    assert(
      seenCooldownWorkerIds.size >= 1 && callbackCooldownCount >= 1,
      `Expected observed cooldowns >= 1 (ws=${seenCooldownWorkerIds.size}, callbacks=${callbackCooldownCount})`
    );
    assert(
      recoveredCooldownWorkerIds.size >= 1,
      `Expected recovered cooldown workers >= 1, got ${recoveredCooldownWorkerIds.size}`
    );
    assert(
      multiAttemptTasks.length >= 1 && reapedOrRequeuedTaskIds.size >= 1 && callbackDisconnectCount >= 1,
      `Expected lease recovery >= 1 (multiAttempt=${multiAttemptTasks.length}, requeued=${reapedOrRequeuedTaskIds.size}, disconnects=${callbackDisconnectCount})`
    );
    assert(
      escalationMessages.length >= 1,
      `Expected @cto escalation board messages >= 1, got ${escalationMessages.length}`
    );

    const elapsedMs = Date.now() - startedAt;
    const summary = {
      ok: true,
      elapsedMs,
      workersTotal: finalWorkers.length,
      managers: finalWorkers.filter((w) => w.roles.includes('manager')).length,
      tier3Workers: finalWorkers.filter((w) => !w.roles.includes('manager')).length,
      missions: {
        total: missions.length,
        verified: verifiedMissions.length
      },
      subtasks: {
        total: subtasks.length,
        verified: verifiedSubtasks.length
      },
      chaos: {
        cooldownsTriggered: callbackCooldownCount,
        cooldownWorkersObserved: seenCooldownWorkerIds.size,
        cooldownWorkersRecovered: recoveredCooldownWorkerIds.size,
        wsDisconnectsTriggered: callbackDisconnectCount,
        reapedOrRequeuedTasks: reapedOrRequeuedTaskIds.size,
        multiAttemptTasksVerified: multiAttemptTasks.length,
        rogueAttemptsTriggered: callbackRogueAttemptCount,
        quarantinedWorkers: quarantinedWorkers.map((w) => ({
          id: w.id,
          name: w.name,
          department: w.department,
          failCount: w.failCount
        })),
        ctoEscalationMessages: escalationMessages.length
      }
    };

    console.log(JSON.stringify(summary, null, 2));
  } finally {
    if (dashboardWs) {
      try {
        dashboardWs.close();
      } catch {
        // ignore
      }
    }
    await Promise.allSettled(runners.map((r) => r.stop()));
    await hub.stop();
    backend.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

runLoadTest()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('[load-test-100] FAILED:', err);
    process.exit(1);
  });
