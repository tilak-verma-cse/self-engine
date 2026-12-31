import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { LocalFsStore } from '@self-engine/storage';
import type { DashboardEventMsg, Deliverable, HubToWorkerMsg } from '@self-engine/protocol';
import { HubServer, LocalBackend } from '../src/index.js';
import { ScopedToolBridge } from '../src/tool-bridge.js';

function createTempDir(prefix = 'se-backend-test-'): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

describe('@self-engine/backend', () => {
  const cleanupDirs: string[] = [];
  const cleanupBackends: LocalBackend[] = [];
  const cleanupHubs: HubServer[] = [];

  afterEach(async () => {
    for (const hub of cleanupHubs.splice(0)) {
      await hub.stop();
    }
    for (const backend of cleanupBackends.splice(0)) {
      backend.close();
    }
    for (const dir of cleanupDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupLocal(): { dir: string; backend: LocalBackend; blobStore: LocalFsStore } {
    const dir = createTempDir();
    cleanupDirs.push(dir);
    const backend = new LocalBackend(path.join(dir, 'hub.sqlite'));
    cleanupBackends.push(backend);
    const blobStore = new LocalFsStore(dir);
    return { dir, backend, blobStore };
  }

  it('registers workers, preserves quarantine & stats on reconnect, and enforces target/tier/DAG claiming', async () => {
    const { backend } = setupLocal();
    const project = await backend.ensureDefaultProject();
    await backend.updateGovernance({ mode: 'autonomous' }, project.id);

    await backend.createDepartment(
      { name: 'backend', description: 'API', ownedPaths: ['src/api/**'] },
      project.id
    );

    const mgr = await backend.registerWorker(
      {
        name: 'mgr-backend',
        department: 'backend',
        roles: ['manager'],
        tier: 'frontier',
        provider: 'mock'
      },
      project.id
    );
    const engLight = await backend.registerWorker(
      {
        name: 'eng-light',
        department: 'backend',
        roles: ['engineer'],
        tier: 'light',
        provider: 'mock'
      },
      project.id
    );
    const engStd = await backend.registerWorker(
      {
        name: 'eng-std',
        department: 'backend',
        roles: ['engineer'],
        tier: 'standard',
        provider: 'mock'
      },
      project.id
    );

    const mission = await backend.createTask(
      {
        kind: 'mission',
        title: 'Build Auth',
        department: 'backend',
        target: '@mgr:backend',
        minTier: 'frontier',
        outputKind: 'decomposition_plan',
        brief: 'Plan auth endpoints',
        brainKeys: ['arch']
      },
      project.id
    );

    // Light engineer cannot claim @mgr:backend
    expect(await backend.claimNextTask(project.id, engLight.id)).toBeNull();
    // Manager claims mission
    const claimedMission = await backend.claimNextTask(project.id, mgr.id);
    expect(claimedMission?.id).toBe(mission.id);

    // Manager submits decomposition plan with DAG dependency s1 -> s2
    const planDeliv: Deliverable = {
      taskId: mission.id,
      workerId: mgr.id,
      workerName: mgr.name,
      outputKind: 'decomposition_plan',
      summary: '2-step plan',
      plan: {
        summary: '2-step plan',
        subtasks: [
          {
            localId: 's1',
            title: 'Step 1',
            target: '@dept:backend',
            minTier: 'standard',
            outputKind: 'git_patch',
            brief: 'Write handler',
            allowedPaths: ['src/api/auth.ts'],
            dependsOn: [],
            files: []
          },
          {
            localId: 's2',
            title: 'Step 2',
            target: '@role:engineer',
            minTier: 'light',
            outputKind: 'git_patch',
            brief: 'Write test',
            allowedPaths: ['src/api/auth.test.ts'],
            dependsOn: ['s1'],
            files: []
          }
        ]
      },
      metadata: {},
      createdAt: new Date().toISOString()
    };

    const subRes = await backend.submitDeliverable(mission.id, mgr.id, planDeliv, 'sha256:0000');
    expect(subRes.task.status).toBe('verified');
    expect(subRes.spawnedSubtasks).toHaveLength(2);
    const [s1, s2] = subRes.spawnedSubtasks;
    expect(s1.brainKeys).toEqual(['arch']);
    expect(s2.brainKeys).toEqual(['arch']);
    expect(s2.dependsOnTaskIds).toEqual([s1.id]);

    // Light engineer cannot claim s1 (minTier=standard) nor s2 (depends on s1)
    expect(await backend.claimNextTask(project.id, engLight.id)).toBeNull();

    // Standard engineer claims s1
    const claimedS1 = await backend.claimNextTask(project.id, engStd.id);
    expect(claimedS1?.id).toBe(s1.id);

    // Rogue patch outside allowedPaths triggers immediate quarantine + @cto escalation
    const roguePatch: Deliverable = {
      taskId: s1.id,
      workerId: engStd.id,
      workerName: engStd.name,
      outputKind: 'git_patch',
      summary: 'Rogue edit',
      patch: [
        'diff --git a/../secrets/leak.txt b/../secrets/leak.txt',
        '--- a/../secrets/leak.txt',
        '+++ b/../secrets/leak.txt',
        '@@ -0,0 +1 @@',
        '+secret'
      ].join('\n'),
      metadata: {},
      createdAt: new Date().toISOString()
    };
    const rogueRes = await backend.submitDeliverable(s1.id, engStd.id, roguePatch);
    expect(rogueRes.quarantined).toBe(true);
    expect(rogueRes.worker.status).toBe('quarantined');
    expect(rogueRes.task.status).toBe('queued');
    expect(rogueRes.boardMessages.some((m) => m.mentions.includes('@cto'))).toBe(true);

    // Reconnecting quarantined worker MUST preserve 'quarantined' and failCount
    const reconnected = await backend.registerWorker(
      {
        name: 'eng-std',
        department: 'backend',
        roles: ['engineer'],
        tier: 'standard',
        provider: 'mock'
      },
      project.id
    );
    expect(reconnected.id).toBe(engStd.id);
    expect(reconnected.status).toBe('quarantined');
    expect(reconnected.failCount).toBe(1);

    // Unquarantine restores idle
    const unq = await backend.unquarantineWorker(engStd.id);
    expect(unq.status).toBe('idle');
    expect(unq.consecutiveFailures).toBe(0);
  });

  it('handles 429 cooldown without consuming maxRetries and reaps offline expired leases cleanly', async () => {
    const { backend } = setupLocal();
    const project = await backend.ensureDefaultProject();
    await backend.updateGovernance({ mode: 'autonomous' }, project.id);

    const w1 = await backend.registerWorker(
      {
        name: 'w-cool',
        department: 'backend',
        roles: ['engineer'],
        tier: 'standard',
        provider: 'mock'
      },
      project.id
    );

    const task = await backend.createTask(
      {
        kind: 'subtask',
        title: 'Rate limited task',
        department: 'backend',
        target: '@dept:backend',
        outputKind: 'spec_doc',
        brief: 'Write doc',
        leaseTtlSec: 1,
        maxRetries: 2
      },
      project.id
    );

    const claimed1 = await backend.claimNextTask(project.id, w1.id);
    expect(claimed1?.attemptCount).toBe(1);

    // 429 cooldown decrements attemptCount back to 0 and releases task
    const cool = await backend.cooldownWorker(w1.id, 0.05, '429 rate limit', task.id);
    expect(cool.worker.status).toBe('cooldown');
    expect(cool.worker.activeTaskId).toBeNull();
    expect(cool.releasedTask?.status).toBe('queued');
    expect(cool.releasedTask?.attemptCount).toBe(0);

    await new Promise((r) => setTimeout(r, 70));
    const swept = await backend.sweepExpiredCooldowns(project.id);
    expect(swept.some((w) => w.id === w1.id && w.status === 'idle')).toBe(true);

    // Re-claim and simulate worker going offline before lease expires
    const claimed2 = await backend.claimNextTask(project.id, w1.id);
    expect(claimed2?.attemptCount).toBe(1);
    const offlineW = await backend.setWorkerOffline(w1.id);
    expect(offlineW?.status).toBe('offline');
    expect(offlineW?.activeTaskId).toBe(task.id);

    // Wait for lease to expire (1s)
    await new Promise((r) => setTimeout(r, 1100));
    const reaped = await backend.reapExpiredLeases(project.id);
    expect(reaped).toHaveLength(1);
    expect(reaped[0].newStatus).toBe('queued');

    // Offline worker must keep 'offline' status but have activeTaskId cleared!
    const afterReapWorker = await backend.getWorker(w1.id);
    expect(afterReapWorker?.status).toBe('offline');
    expect(afterReapWorker?.activeTaskId).toBeNull();
  });

  it('enforces supervised & gatekeeper approval and verification flows', async () => {
    const { backend } = setupLocal();
    const project = await backend.ensureDefaultProject();
    await backend.updateGovernance(
      { mode: 'gatekeeper', quarantineAfterFailures: 2 },
      project.id
    );

    const w = await backend.registerWorker(
      {
        name: 'mgr-1',
        department: 'frontend',
        roles: ['manager', 'engineer'],
        tier: 'frontier',
        provider: 'mock'
      },
      project.id
    );

    const mission = await backend.createTask(
      {
        kind: 'mission',
        title: 'UI Mission',
        department: 'frontend',
        target: '@mgr:frontend',
        outputKind: 'decomposition_plan',
        brief: 'Build UI'
      },
      project.id
    );
    expect(mission.status).toBe('pending_approval');

    const approved = await backend.approveTask(mission.id, true, 'Go ahead');
    expect(approved.task.status).toBe('queued');

    const claimed = await backend.claimNextTask(project.id, w.id);
    expect(claimed?.id).toBe(mission.id);

    const submitted = await backend.submitDeliverable(
      mission.id,
      w.id,
      {
        taskId: mission.id,
        workerId: w.id,
        workerName: w.name,
        outputKind: 'decomposition_plan',
        summary: 'UI subtasks',
        plan: {
          summary: 'UI subtasks',
          subtasks: [
            {
              localId: 'ui-1',
              title: 'Button',
              target: '@dept:frontend',
              minTier: 'standard',
              outputKind: 'spec_doc',
              brief: 'Button spec',
              allowedPaths: [],
              dependsOn: [],
              files: []
            }
          ]
        },
        metadata: {},
        createdAt: new Date().toISOString()
      },
      'sha256:abcd'
    );
    expect(submitted.task.status).toBe('submitted');
    expect(submitted.spawnedSubtasks[0].status).toBe('pending_approval');

    const approvedPlan = await backend.approveTask(mission.id, true);
    expect(approvedPlan.task.status).toBe('verified');
    expect(approvedPlan.spawnedSubtasks[0].status).toBe('queued');

    // Verify failure quarantine threshold
    const childId = approvedPlan.spawnedSubtasks[0].id;
    await backend.claimNextTask(project.id, w.id);
    await backend.submitDeliverable(childId, w.id, {
      taskId: childId,
      workerId: w.id,
      workerName: w.name,
      outputKind: 'spec_doc',
      summary: 'Draft 1',
      content: 'draft',
      metadata: {},
      createdAt: new Date().toISOString()
    });
    const v1 = await backend.verifyTask(childId, false, 'Needs detail');
    expect(v1.task.status).toBe('rejected');
    expect(v1.quarantined).toBe(false);

    // Re-queue rejected task via approveTask and fail verification again -> quarantine at 2
    await backend.approveTask(childId, true);
    await backend.claimNextTask(project.id, w.id);
    await backend.submitDeliverable(childId, w.id, {
      taskId: childId,
      workerId: w.id,
      workerName: w.name,
      outputKind: 'spec_doc',
      summary: 'Draft 2',
      content: 'draft 2',
      metadata: {},
      createdAt: new Date().toISOString()
    });
    const v2 = await backend.verifyTask(childId, false, 'Still bad');
    expect(v2.quarantined).toBe(true);
    expect(v2.worker?.status).toBe('quarantined');
  });

  it('serves HTTP/WS API, auth gating, zero-trust context bundle, web-relay, and dashboard SPA', async () => {
    const { dir, backend, blobStore } = setupLocal();

    // Setup sample repoRoot with allowed and secret files
    const repoRoot = path.join(dir, 'repo');
    const distDir = path.join(dir, 'dashboard-dist');
    mkdirSync(path.join(repoRoot, 'src', 'api'), { recursive: true });
    mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
    mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    writeFileSync(path.join(repoRoot, 'src', 'api', 'hello.ts'), 'export const hello = 1;\n');
    writeFileSync(path.join(repoRoot, '.env'), 'SECRET=topsecret\n');
    writeFileSync(path.join(repoRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(path.join(distDir, 'index.html'), '<html><body>Self Engine UI</body></html>');
    writeFileSync(path.join(distDir, 'assets', 'app.js'), 'console.log("ok");');

    const hub = new HubServer({
      backend,
      blobStore,
      port: 0,
      repoRoot,
      dashboardDistDir: distDir,
      dispatchIntervalMs: 50,
      reapIntervalMs: 150,
      coordinatorToken: 'secret-cto-token'
    });
    cleanupHubs.push(hub);
    const { url } = await hub.start();
    const wsBase = url.replace(/^http/, 'ws');

    // Public endpoints work without token
    const healthRes = await fetch(`${url}/api/health`);
    expect(healthRes.status).toBe(200);
    expect((await healthRes.json()).ok).toBe(true);

    // Static Dashboard & SPA fallback work without token
    const spaRes = await fetch(`${url}/roster`);
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain('Self Engine UI');
    const assetRes = await fetch(`${url}/assets/app.js`);
    expect(assetRes.status).toBe(200);
    expect(await assetRes.text()).toContain('console.log');

    // Protected endpoint rejects missing token
    const unauthState = await fetch(`${url}/api/state`);
    expect(unauthState.status).toBe(401);

    // Dev login issues valid HMAC token
    const loginRes = await fetch(`${url}/api/auth/dev-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Alice', email: 'alice@example.com' })
    });
    expect(loginRes.status).toBe(200);
    const loginData = (await loginRes.json()) as { token: string; user: { name: string } };
    expect(loginData.user.name).toBe('Alice');

    const meRes = await fetch(`${url}/api/auth/me`, {
      headers: { Authorization: `Bearer ${loginData.token}` }
    });
    expect((await meRes.json()).authenticated).toBe(true);

    const authHeaders = {
      Authorization: 'Bearer secret-cto-token',
      'Content-Type': 'application/json'
    };

    // Set autonomous mode, create brain doc & department
    await fetch(`${url}/api/project/governance`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'autonomous' })
    });
    await fetch(`${url}/api/brain/arch`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ content: 'Architecture spec' })
    });
    await fetch(`${url}/api/brain/secret-other`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ content: 'Do not leak' })
    });
    await fetch(`${url}/api/departments`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'api', ownedPaths: ['src/api/**'] })
    });

    // Connect Dashboard WS & verify snapshot
    const dashEvents: DashboardEventMsg[] = [];
    const dashWs = new WebSocket(`${wsBase}/ws/dashboard?token=${encodeURIComponent(loginData.token)}`);
    dashWs.on('message', (raw) => {
      dashEvents.push(JSON.parse(raw.toString()) as DashboardEventMsg);
    });
    await waitFor(() => dashEvents.some((e) => e.type === 'snapshot'));

    // Connect Worker WS (web-relay provider to test relay endpoints too!)
    const workerMsgs: HubToWorkerMsg[] = [];
    const workerWs = new WebSocket(`${wsBase}/ws`, {
      headers: { Authorization: `Bearer ${loginData.token}` }
    });
    await new Promise<void>((resolve) => workerWs.once('open', () => resolve()));
    workerWs.on('message', (raw) => {
      workerMsgs.push(JSON.parse(raw.toString()) as HubToWorkerMsg);
    });
    workerWs.send(
      JSON.stringify({
        type: 'worker:register',
        name: 'relay-worker-1',
        deviceId: 'browser-1',
        ownerLabel: 'Alice',
        department: 'api',
        roles: ['engineer'],
        tier: 'standard',
        provider: 'web-relay'
      })
    );
    await waitFor(() => workerMsgs.some((m) => m.type === 'registered'));
    const regMsg = workerMsgs.find((m) => m.type === 'registered')!;
    const workerId = regMsg.type === 'registered' ? regMsg.worker.id : '';

    // Create task -> Hub auto-dispatches to connected worker
    const taskRes = await fetch(`${url}/api/tasks`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        kind: 'subtask',
        title: 'Relay API fix',
        department: 'api',
        target: '@dept:api',
        outputKind: 'git_patch',
        brief: 'Update hello.ts',
        brainKeys: ['arch'],
        allowedPaths: ['src/api/**']
      })
    });
    expect(taskRes.status).toBe(201);
    const { task } = (await taskRes.json()) as { task: { id: string } };

    await waitFor(() => workerMsgs.some((m) => m.type === 'task:dispatch'));

    // Zero-trust context bundle only exposes src/api/hello.ts and brain doc 'arch'
    const ctxRes = await fetch(`${url}/api/tasks/${task.id}/context`, { headers: authHeaders });
    expect(ctxRes.status).toBe(200);
    const ctx = (await ctxRes.json()) as {
      brainDocs: Record<string, string>;
      files: Record<string, string>;
    };
    expect(Object.keys(ctx.brainDocs)).toEqual(['arch']);
    expect(Object.keys(ctx.files)).toEqual(['src/api/hello.ts']);

    // Web-Relay pending -> submit -> result + WS relay:response
    const pendingRes = await fetch(`${url}/api/relay/pending`, { headers: authHeaders });
    const pendingData = (await pendingRes.json()) as {
      items: Array<{ task: { id: string }; compiledPrompt: string }>;
    };
    expect(pendingData.items).toHaveLength(1);
    expect(pendingData.items[0].compiledPrompt).toContain('Update hello.ts');

    const submitRelay = await fetch(`${url}/api/relay/submit`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        taskId: task.id,
        workerId,
        rawText: 'diff --git a/src/api/hello.ts b/src/api/hello.ts\n--- a/src/api/hello.ts\n+++ b/src/api/hello.ts\n@@ -1 +1 @@\n-export const hello = 1;\n+export const hello = 2;\n'
      })
    });
    expect(submitRelay.status).toBe(200);
    await waitFor(() => workerMsgs.some((m) => m.type === 'relay:response'));

    const relayResult = await (
      await fetch(`${url}/api/relay/result/${task.id}`, { headers: authHeaders })
    ).json();
    expect(relayResult.ready).toBe(true);

    // Worker uploads deliverable blob and sends task:complete over WS
    const deliverable: Deliverable = {
      taskId: task.id,
      workerId,
      workerName: 'relay-worker-1',
      outputKind: 'git_patch',
      summary: 'Updated hello',
      patch:
        'diff --git a/src/api/hello.ts b/src/api/hello.ts\n--- a/src/api/hello.ts\n+++ b/src/api/hello.ts\n@@ -1 +1 @@\n-export const hello = 1;\n+export const hello = 2;\n',
      metadata: {},
      createdAt: new Date().toISOString()
    };
    const blobRes = await fetch(`${url}/api/blobs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(deliverable)
    });
    expect(blobRes.status).toBe(201);
    const blobMeta = (await blobRes.json()) as { ref: string };

    // Verify GET /api/blobs/:ref with URL-encoded sha256%3A... ref
    const getBlobRes = await fetch(`${url}/api/blobs/${encodeURIComponent(blobMeta.ref)}`, {
      headers: authHeaders
    });
    expect(getBlobRes.status).toBe(200);

    workerWs.send(
      JSON.stringify({
        type: 'task:complete',
        workerId,
        taskId: task.id,
        deliverableRef: blobMeta.ref,
        summary: 'Updated hello'
      })
    );

    await waitFor(() =>
      dashEvents.some(
        (e) => e.type === 'task:updated' && e.task.id === task.id && e.task.status === 'verified'
      )
    );

    workerWs.close();
    dashWs.close();
  });

  it('validates Supabase SQL migration RLS, storage policies, and atomic RPC invariants', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const sqlPath = path.resolve(
      here,
      '..',
      '..',
      '..',
      'supabase',
      'migrations',
      '20261217000001_init_self_engine.sql'
    );
    const sql = readFileSync(sqlPath, 'utf8');

    const tables = [
      'projects',
      'project_members',
      'departments',
      'workers',
      'tasks',
      'brain_docs',
      'board_messages',
      'relay_responses'
    ];
    for (const table of tables) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`);
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`);
    }

    expect(sql).toContain('CREATE TRIGGER trg_projects_add_owner');
    expect(sql).toContain('public.is_project_member(p_project_id TEXT)');
    expect(sql).toContain('public.is_project_admin(p_project_id TEXT)');
    expect(sql).toContain("SET search_path = ''");
    expect(sql).toContain('TO authenticated');
    expect(sql).toContain('(select auth.uid())');
    expect(sql).toContain("'self-engine-blobs'");
    expect(sql).toContain('ON storage.objects');
    expect(sql).toContain('FOR SELECT TO authenticated');
    expect(sql).toContain('FOR INSERT TO authenticated');
    expect(sql).toContain('FOR UPDATE TO authenticated');
    expect(sql).toContain('FOR DELETE TO authenticated');

    expect(sql).toContain('REVOKE ALL ON FUNCTION public.claim_next_task(TEXT, TEXT) FROM PUBLIC, anon');
    expect(sql).toContain(
      'GRANT EXECUTE ON FUNCTION public.claim_next_task(TEXT, TEXT) TO authenticated, service_role'
    );
    expect(sql).toContain('REVOKE ALL ON FUNCTION public.reap_expired_leases(TEXT) FROM PUBLIC, anon');
    expect(sql).toContain(
      'GRANT EXECUTE ON FUNCTION public.reap_expired_leases(TEXT) TO authenticated, service_role'
    );
    expect(sql).toContain("regexp_replace(trim(v_task.target), '^@', '')");
    expect(sql).toContain("v_clean_target LIKE 'dept:%'");
    expect(sql).toContain("CASE WHEN status = 'busy' THEN 'idle' ELSE status END");
    expect(sql).toContain('active_task_id = NULL');
  });

  it('prevents failTask from resetting non-leased tasks or unquarantining quarantined workers', async () => {
    const { backend } = setupLocal();
    const project = await backend.ensureDefaultProject();
    await backend.updateGovernance({ mode: 'autonomous', quarantineAfterFailures: 3 }, project.id);

    const w = await backend.registerWorker(
      {
        name: 'w-fail-guard',
        department: 'backend',
        roles: ['engineer'],
        tier: 'standard',
        provider: 'mock'
      },
      project.id
    );

    const t1 = await backend.createTask(
      {
        kind: 'subtask',
        title: 'Task 1',
        department: 'backend',
        target: '@dept:backend',
        outputKind: 'spec_doc',
        brief: 'Write spec'
      },
      project.id
    );

    // Queued task cannot be failed
    await expect(backend.failTask(t1.id, w.id, 'not leased')).rejects.toThrow(/not leased/);

    // Claim and complete t1 -> verified
    await backend.claimNextTask(project.id, w.id);
    await backend.submitDeliverable(t1.id, w.id, {
      taskId: t1.id,
      workerId: w.id,
      workerName: w.name,
      outputKind: 'spec_doc',
      summary: 'Done',
      content: 'ok',
      metadata: {},
      createdAt: new Date().toISOString()
    });
    expect((await backend.getTask(t1.id))?.status).toBe('verified');

    // Verified task cannot be reset by failTask
    await expect(backend.failTask(t1.id, w.id, 'tamper')).rejects.toThrow(/not leased/);
    expect((await backend.getTask(t1.id))?.status).toBe('verified');

    // Quarantine worker via rogue patch on t2, then test failTask preserves 'quarantined' on t3
    const t2 = await backend.createTask(
      {
        kind: 'subtask',
        title: 'Task 2',
        department: 'backend',
        target: '@dept:backend',
        outputKind: 'git_patch',
        brief: 'Patch',
        allowedPaths: ['src/api/**']
      },
      project.id
    );
    await backend.claimNextTask(project.id, w.id);
    const rogue = await backend.submitDeliverable(t2.id, w.id, {
      taskId: t2.id,
      workerId: w.id,
      workerName: w.name,
      outputKind: 'git_patch',
      summary: 'Escape',
      patch: 'diff --git a/.env b/.env\n--- a/.env\n+++ b/.env\n@@ -0,0 +1 @@\n+X=1\n',
      metadata: {},
      createdAt: new Date().toISOString()
    });
    expect(rogue.worker.status).toBe('quarantined');

    // Wrong worker cannot fail w2's leased task
    const t3 = await backend.createTask(
      {
        kind: 'subtask',
        title: 'Task 3',
        department: 'frontend',
        target: '@w-healthy',
        outputKind: 'spec_doc',
        brief: 'Another'
      },
      project.id
    );
    const w2 = await backend.registerWorker(
      {
        name: 'w-healthy',
        department: 'frontend',
        roles: ['engineer'],
        tier: 'standard',
        provider: 'mock'
      },
      project.id
    );
    const claimedT3 = await backend.claimNextTask(project.id, w2.id);
    expect(claimedT3?.id).toBe(t3.id);
    await expect(backend.failTask(t3.id, w.id, 'hijack')).rejects.toThrow(/another worker/);

    // If a worker becomes quarantined while holding another lease, failTask preserves 'quarantined'
    const w3 = await backend.registerWorker(
      {
        name: 'w-quar-preserve',
        department: 'qa',
        roles: ['qa'],
        tier: 'standard',
        provider: 'mock'
      },
      project.id
    );
    await backend.updateGovernance({ mode: 'supervised', quarantineAfterFailures: 1 }, project.id);
    const t4 = await backend.createTask(
      {
        kind: 'subtask',
        title: 'Task 4',
        department: 'qa',
        target: '@w-quar-preserve',
        outputKind: 'spec_doc',
        brief: 'Supervised task'
      },
      project.id
    );
    expect((await backend.claimNextTask(project.id, w3.id))?.id).toBe(t4.id);
    await backend.submitDeliverable(t4.id, w3.id, {
      taskId: t4.id,
      workerId: w3.id,
      workerName: w3.name,
      outputKind: 'spec_doc',
      summary: 'Draft',
      content: 'draft',
      metadata: {},
      createdAt: new Date().toISOString()
    });
    const t5 = await backend.createTask(
      {
        kind: 'subtask',
        title: 'Task 5',
        department: 'qa',
        target: '@w-quar-preserve',
        outputKind: 'spec_doc',
        brief: 'Second task'
      },
      project.id
    );
    expect((await backend.claimNextTask(project.id, w3.id))?.id).toBe(t5.id);
    // Reject t4 -> quarantines w3 while w3 holds t5
    const vRes = await backend.verifyTask(t4.id, false, 'Reject');
    expect(vRes.worker?.status).toBe('quarantined');

    // Raise threshold above consecutiveFailures so failTask would set 'idle' if it didn't preserve 'quarantined'
    await backend.updateGovernance({ mode: 'supervised', quarantineAfterFailures: 10 }, project.id);
    const fRes = await backend.failTask(t5.id, w3.id, 'fail while quarantined');
    expect(fRes.worker.status).toBe('quarantined');
  });

  it('catches quoted multi-hunk diffs, quoted rename-to, symlink mode 120000, and .env patches with immediate quarantine', async () => {
    const { backend } = setupLocal();
    const project = await backend.ensureDefaultProject();
    await backend.updateGovernance({ mode: 'autonomous', quarantineAfterFailures: 5 }, project.id);

    const patches = [
      {
        name: 'quoted multi-hunk out-of-bounds',
        allowedPaths: ['src/api/**'],
        patch: [
          'diff --git a/src/api/ok.ts b/src/api/ok.ts',
          '--- a/src/api/ok.ts',
          '+++ b/src/api/ok.ts',
          '@@ -1 +1 @@',
          '-export const a = 1;',
          '+export const a = 2;',
          'diff --git "a/src/api/ok.ts" "b/../secrets/leak.txt"',
          '--- "a/src/api/ok.ts"',
          '+++ "b/../secrets/leak.txt"',
          '@@ -0,0 +1 @@',
          '+secret'
        ].join('\n')
      },
      {
        name: 'quoted rename to',
        allowedPaths: ['src/api/**'],
        patch: [
          'diff --git a/src/api/ok.ts "b/../secrets/leak.txt"',
          'similarity index 100%',
          'rename from src/api/ok.ts',
          'rename to "../secrets/leak.txt"'
        ].join('\n')
      },
      {
        name: 'symlink mode 120000',
        allowedPaths: ['src/api/**'],
        patch: [
          'diff --git a/src/api/link b/src/api/link',
          'new file mode 120000',
          'index 0000000..1111111',
          '--- /dev/null',
          '+++ b/src/api/link',
          '@@ -0,0 +1 @@',
          '+/etc/passwd'
        ].join('\n')
      },
      {
        name: '.env patch even with empty allowedPaths',
        allowedPaths: [] as string[],
        patch: [
          'diff --git a/.env b/.env',
          '--- a/.env',
          '+++ b/.env',
          '@@ -0,0 +1 @@',
          '+SECRET=pwn'
        ].join('\n')
      }
    ];

    for (let i = 0; i < patches.length; i++) {
      const tc = patches[i];
      const w = await backend.registerWorker(
        {
          name: `rogue-tester-${i}`,
          department: 'backend',
          roles: ['engineer'],
          tier: 'standard',
          provider: 'mock'
        },
        project.id
      );
      const t = await backend.createTask(
        {
          kind: 'subtask',
          title: tc.name,
          department: 'backend',
          target: `@${w.name}`,
          outputKind: 'git_patch',
          brief: tc.name,
          allowedPaths: tc.allowedPaths
        },
        project.id
      );
      await backend.claimNextTask(project.id, w.id);
      const res = await backend.submitDeliverable(t.id, w.id, {
        taskId: t.id,
        workerId: w.id,
        workerName: w.name,
        outputKind: 'git_patch',
        summary: tc.name,
        patch: tc.patch,
        metadata: {},
        createdAt: new Date().toISOString()
      });
      expect(res.quarantined, tc.name).toBe(true);
      expect(res.worker.status, tc.name).toBe('quarantined');
    }
  });

  it('resolves default dashboardDistDir to packages/dashboard/dist and serves HTTP 200 on GET /', async () => {
    const { backend, blobStore } = setupLocal();
    const hub = new HubServer({
      backend,
      blobStore,
      port: 0
    });
    cleanupHubs.push(hub);
    const { url } = await hub.start();

    const res = await fetch(`${url}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html.toLowerCase()).toContain('<!doctype html>');
  });

  it('serves GET /api/packs and applies workflow packs idempotently via POST /api/packs/apply', async () => {
    const { backend, blobStore } = setupLocal();
    const hub = new HubServer({
      backend,
      blobStore,
      port: 0,
      requireAuth: true
    });
    cleanupHubs.push(hub);
    const { url } = await hub.start();

    // GET /api/packs returns both built-in packs
    const packsRes = await fetch(`${url}/api/packs`);
    expect(packsRes.status).toBe(200);
    const packsJson = (await packsRes.json()) as {
      packs: Array<{ id: string; departments: Array<{ name: string }>; brainTemplates: Record<string, string> }>;
    };
    expect(packsJson.packs.map((p) => p.id)).toEqual(['software-company', 'discovery-lab']);

    // POST /api/packs/apply requires authentication
    const unauthRes = await fetch(`${url}/api/packs/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ packId: 'discovery-lab' })
    });
    expect(unauthRes.status).toBe(401);

    const loginRes = await fetch(`${url}/api/auth/dev-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'cto' })
    });
    const { token } = (await loginRes.json()) as { token: string };
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    };

    // Invalid packId returns 400
    const badRes = await fetch(`${url}/api/packs/apply`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ packId: 'non-existent' })
    });
    expect(badRes.status).toBe(400);

    // First apply creates departments, writes brain docs, and posts board announcement
    const apply1 = await fetch(`${url}/api/packs/apply`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ packId: 'discovery-lab' })
    });
    expect(apply1.status).toBe(200);
    const res1 = (await apply1.json()) as {
      applied: boolean;
      packId: string;
      departmentsCreated: string[];
      brainDocsWritten: string[];
    };
    expect(res1.applied).toBe(true);
    expect(res1.packId).toBe('discovery-lab');
    expect(res1.departmentsCreated).toEqual(['research', 'experiments', 'synthesis']);
    expect(res1.brainDocsWritten.length).toBeGreaterThan(0);

    const firstBrainKey = res1.brainDocsWritten[0];
    await backend.putBrainDoc(firstBrainKey, '# Custom User Edit', 'cto');

    // Second apply without overwrite is idempotent (0 new departments, 0 brain docs overwritten)
    const apply2 = await fetch(`${url}/api/packs/apply`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ packId: 'discovery-lab' })
    });
    expect(apply2.status).toBe(200);
    const res2 = (await apply2.json()) as {
      applied: boolean;
      packId: string;
      departmentsCreated: string[];
      brainDocsWritten: string[];
    };
    expect(res2.applied).toBe(true);
    expect(res2.departmentsCreated).toEqual([]);
    expect(res2.brainDocsWritten).toEqual([]);
    expect((await backend.getBrainDoc(firstBrainKey))?.content).toBe('# Custom User Edit');

    // Apply with overwrite: true rewrites brain templates without duplicating departments
    const apply3 = await fetch(`${url}/api/packs/apply`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ packId: 'discovery-lab', overwrite: true })
    });
    expect(apply3.status).toBe(200);
    const res3 = (await apply3.json()) as {
      applied: boolean;
      packId: string;
      departmentsCreated: string[];
      brainDocsWritten: string[];
    };
    expect(res3.departmentsCreated).toEqual([]);
    expect(res3.brainDocsWritten).toEqual(res1.brainDocsWritten);
    expect((await backend.getBrainDoc(firstBrainKey))?.content).not.toBe('# Custom User Edit');

    const messages = await backend.listBoardMessages({ room: 'general' });
    expect(messages.some((m) => m.body.includes('Discovery Lab') && m.body.includes('discovery-lab'))).toBe(true);
  });

  it('handles serverless HTTP requests via handleHttpRequest without calling start()', async () => {
    const { backend, blobStore } = setupLocal();
    const hub = new HubServer({ backend, blobStore });

    // Create a minimal mock req/res pair using node:http
    const { createServer } = await import('node:http');
    const srv = createServer((req, res) => {
      void hub.handleHttpRequest(req, res);
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as { ok: boolean; project: { id: string } };
      expect(healthJson.ok).toBe(true);
      expect(healthJson.project.id).toBeTruthy();

      const packsRes = await fetch(`http://127.0.0.1:${port}/api/packs`);
      expect(packsRes.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('supports full HTTP-only worker lifecycle (register, claim, heartbeat, cooldown, complete, fail)', async () => {
    const { backend, blobStore } = setupLocal();
    const hub = new HubServer({ backend, blobStore, port: 0, requireAuth: true });
    cleanupHubs.push(hub);
    const { url } = await hub.start();

    const loginRes = await fetch(`${url}/api/auth/dev-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Alice CTO', email: 'alice@example.com' })
    });
    const { token } = (await loginRes.json()) as { token: string };
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    };

    await backend.updateGovernance({ mode: 'autonomous' });
    await backend.createDepartment({ name: 'backend', ownedPaths: ['src/**'] });

    // Register via HTTP without ownerLabel/ownerEmail -> defaults from authenticated user
    const regRes = await fetch(`${url}/api/workers/register`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: 'http-eng-1',
        department: 'backend',
        roles: ['engineer'],
        tier: 'standard',
        provider: 'mock'
      })
    });
    expect(regRes.status).toBe(200);
    const { worker } = (await regRes.json()) as {
      worker: { id: string; ownerLabel: string; ownerEmail: string | null };
    };
    expect(worker.ownerLabel).toBe('Alice CTO');
    expect(worker.ownerEmail).toBe('alice@example.com');

    // Create 2 tasks
    const createTask = async (title: string) => {
      const res = await fetch(`${url}/api/tasks`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          kind: 'subtask',
          title,
          department: 'backend',
          target: '@dept:backend',
          outputKind: 'spec_doc',
          brief: title
        })
      });
      return ((await res.json()) as { task: { id: string } }).task;
    };
    const t1 = await createTask('HTTP Task 1');
    const t2 = await createTask('HTTP Task 2');

    // Claim t1
    const claim1 = await fetch(`${url}/api/workers/${worker.id}/claim`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}'
    });
    expect(claim1.status).toBe(200);
    const claimed1 = (await claim1.json()) as { task: { id: string } | null };
    expect(claimed1.task?.id).toBe(t1.id);

    // Heartbeat
    const hbRes = await fetch(`${url}/api/workers/${worker.id}/heartbeat`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ activeTaskId: t1.id })
    });
    expect(hbRes.status).toBe(200);

    // Cooldown releases t1 back to queued
    const cdRes = await fetch(`${url}/api/workers/${worker.id}/cooldown`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ taskId: t1.id, retryAfterSec: 1, reason: '429 test' })
    });
    expect(cdRes.status).toBe(200);
    const cdJson = (await cdRes.json()) as { ok: boolean; worker: { status: string } };
    expect(cdJson.ok).toBe(true);
    expect(cdJson.worker.status).toBe('cooldown');
    expect((await backend.getTask(t1.id))?.status).toBe('queued');

    // Wait for cooldown to expire, then sweep & claim t1 again
    await new Promise((r) => setTimeout(r, 1100));
    await backend.sweepExpiredCooldowns();

    const claim2 = await fetch(`${url}/api/workers/${worker.id}/claim`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}'
    });
    const claimed2 = (await claim2.json()) as { task: { id: string } | null };
    expect(claimed2.task?.id).toBe(t1.id);

    // Upload deliverable blob and complete via HTTP
    const deliv: Deliverable = {
      taskId: t1.id,
      workerId: worker.id,
      workerName: 'http-eng-1',
      outputKind: 'spec_doc',
      summary: 'Done over HTTP',
      content: '# Spec\nAll good.',
      metadata: {},
      createdAt: new Date().toISOString()
    };
    const blobRes = await fetch(`${url}/api/blobs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(deliv)
    });
    const blobMeta = (await blobRes.json()) as { ref: string };

    const completeRes = await fetch(`${url}/api/workers/${worker.id}/complete`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ taskId: t1.id, deliverableRef: blobMeta.ref, summary: 'Done over HTTP' })
    });
    expect(completeRes.status).toBe(200);
    const completeJson = (await completeRes.json()) as {
      ok: boolean;
      result: { task: { status: string } };
    };
    expect(completeJson.ok).toBe(true);
    expect(completeJson.result.task.status).toBe('verified');

    // Claim t2 and fail via HTTP
    const claim3 = await fetch(`${url}/api/workers/${worker.id}/claim`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}'
    });
    const claimed3 = (await claim3.json()) as { task: { id: string } | null };
    expect(claimed3.task?.id).toBe(t2.id);

    const failRes = await fetch(`${url}/api/workers/${worker.id}/fail`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ taskId: t2.id, reason: 'Simulated HTTP failure' })
    });
    expect(failRes.status).toBe(200);
    const failJson = (await failRes.json()) as { ok: boolean };
    expect(failJson.ok).toBe(true);
  });

  it('completes a decomposition_plan mission directly via POST /api/relay/submit without WebSocket', async () => {
    const { backend, blobStore } = setupLocal();
    const hub = new HubServer({ backend, blobStore, port: 0 });
    cleanupHubs.push(hub);
    const { url } = await hub.start();

    await backend.updateGovernance({ mode: 'autonomous' });
    await backend.createDepartment({ name: 'backend', ownedPaths: ['src/**'] });

    // Register a web-relay manager without opening any WebSocket
    const regRes = await fetch(`${url}/api/workers/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'browser-mgr',
        department: 'backend',
        roles: ['manager'],
        tier: 'frontier',
        provider: 'web-relay'
      })
    });
    const { worker } = (await regRes.json()) as { worker: { id: string } };

    const taskRes = await fetch(`${url}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'mission',
        title: 'Serverless Mission',
        department: 'backend',
        target: '@mgr:backend',
        minTier: 'frontier',
        outputKind: 'decomposition_plan',
        brief: 'Decompose work'
      })
    });
    const { task } = (await taskRes.json()) as { task: { id: string } };

    // Claim via HTTP
    const claimRes = await fetch(`${url}/api/workers/${worker.id}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    expect(((await claimRes.json()) as { task: { id: string } | null }).task?.id).toBe(task.id);

    // Submit raw decomposition_plan JSON via POST /api/relay/submit (no WS)
    const rawPlan = [
      '```json',
      JSON.stringify({
        summary: '2-part serverless plan',
        subtasks: [
          {
            localId: 's1',
            title: 'Implement endpoint',
            target: '@dept:backend',
            minTier: 'standard',
            outputKind: 'git_patch',
            brief: 'Add route',
            allowedPaths: ['src/**'],
            dependsOn: [],
            files: []
          }
        ]
      }),
      '```'
    ].join('\n');

    const relayRes = await fetch(`${url}/api/relay/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId: task.id, workerId: worker.id, rawText: rawPlan })
    });
    expect(relayRes.status).toBe(200);
    const relayJson = (await relayRes.json()) as {
      ok: boolean;
      completedDirectly: boolean;
      deliverableRef: string;
      result: { task: { status: string }; spawnedSubtasks: Array<{ title: string }> };
    };
    expect(relayJson.ok).toBe(true);
    expect(relayJson.completedDirectly).toBe(true);
    expect(relayJson.deliverableRef).toBeTruthy();
    expect(relayJson.result.task.status).toBe('verified');
    expect(relayJson.result.spawnedSubtasks.map((s) => s.title)).toEqual(['Implement endpoint']);
  });

  it('hardens cookie decoding, dev-login disable flag, and worker WS spoofing checks', async () => {
    const { backend, blobStore } = setupLocal();
    const hub = new HubServer({ backend, blobStore, port: 0, requireAuth: true });
    cleanupHubs.push(hub);
    const { url } = await hub.start();

    // Malformed percent-encoding in se_session cookie should return 401, not 500/crash
    const badCookieRes = await fetch(`${url}/api/state`, {
      headers: { Cookie: 'se_session=%E0%A4%A' }
    });
    expect(badCookieRes.status).toBe(401);
    expect(badCookieRes.headers.get('x-content-type-options')).toBe('nosniff');

    // SELF_ENGINE_DISABLE_DEV_LOGIN=true blocks /api/auth/dev-login
    const prev = process.env.SELF_ENGINE_DISABLE_DEV_LOGIN;
    process.env.SELF_ENGINE_DISABLE_DEV_LOGIN = 'true';
    try {
      const disabledRes = await fetch(`${url}/api/auth/dev-login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'blocked' })
      });
      expect(disabledRes.status).toBe(403);
    } finally {
      if (prev === undefined) {
        delete process.env.SELF_ENGINE_DISABLE_DEV_LOGIN;
      } else {
        process.env.SELF_ENGINE_DISABLE_DEV_LOGIN = prev;
      }
    }

    // Worker WebSocket rejects heartbeat spoofed for another workerId
    const wsUrl = url.replace('http://', 'ws://') + '/ws';
    const loginRes = await fetch(`${url}/api/auth/dev-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ws-tester' })
    });
    const { token } = (await loginRes.json()) as { token: string };

    const errMsg = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('Timed out waiting for WS error response'));
      }, 3000);
      ws.on('open', () => {
        ws.send(
          JSON.stringify({
            type: 'worker:heartbeat',
            workerId: 'other-worker-id'
          })
        );
      });
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8')) as { type: string; message?: string };
        if (msg.type === 'error') {
          clearTimeout(timer);
          ws.close();
          resolve(msg.message ?? '');
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    expect(errMsg).toContain('Unauthorized workerId');

    // Malformed Host header returns 400 Bad Request instead of throwing unhandled URL error
    const { port } = new URL(url);
    const http = await import('node:http');
    const badHostStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: Number(port),
          path: '/api/health',
          headers: { Host: 'bad host:99999' }
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on('error', reject);
      req.end();
    });
    expect(badHostStatus).toBe(400);
  });

  it('bounds ScopedToolBridge read_file reads and truncates cleanly', async () => {
    const dir = createTempDir('se-bridge-read-');
    cleanupDirs.push(dir);
    const filePath = path.join(dir, 'sample.txt');
    writeFileSync(filePath, 'abcdefghij', 'utf8');

    const bridge = new ScopedToolBridge({ allowedRoots: [dir] });
    const res = await bridge.invoke('read_file', { path: filePath, maxBytes: 4 });
    expect(res.status).toBe('executed');
    expect(res.result).toEqual({
      path: filePath,
      size: 10,
      truncated: true,
      content: 'abcd'
    });

    const zeroRes = await bridge.invoke('read_file', { path: filePath, maxBytes: 0 });
    expect(zeroRes.status).toBe('executed');
    expect(zeroRes.result).toEqual({
      path: filePath,
      size: 10,
      truncated: true,
      content: ''
    });
  });
});
