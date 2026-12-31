import { execFile as execFileCb } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { HubServer, LocalBackend } from '@self-engine/backend';
import { LocalFsStore } from '@self-engine/storage';
import { MockAdapter, WorkerRunner } from '@self-engine/worker';
import { afterEach, describe, expect, it } from 'vitest';
import { createMcpServer, runVerificationCommand } from '../src/index.js';

const execFile = promisify(execFileCb);

const EXPECTED_17_TOOLS = [
  'swarm_status',
  'swarm_roster',
  'swarm_set_governance',
  'swarm_department_create',
  'swarm_brain_read',
  'swarm_brain_write',
  'swarm_post',
  'swarm_board_read',
  'swarm_assign_mission',
  'swarm_assign_task',
  'swarm_approve',
  'swarm_wait',
  'swarm_inspect_deliverable',
  'swarm_apply_worktree',
  'swarm_verify_result',
  'swarm_apply_pack',
  'swarm_run_verification',
  'swarm_local_tool',
  'swarm_approve_tool'
] as const;

function parseToolJson<T>(res: { isError?: boolean; content: unknown }): T {
  const blocks = res.content as Array<{ type: string; text: string }>;
  const text = blocks[0]?.text ?? '';
  if (res.isError) {
    throw new Error(`MCP tool returned error: ${text}`);
  }
  return JSON.parse(text) as T;
}

async function initTempGitRepo(prefix = 'self-engine-e2e-repo-'): Promise<string> {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  await execFile('git', ['-C', dir, 'init']);
  await execFile('git', ['-C', dir, 'config', 'user.email', 'cto@self-engine.local']);
  await execFile('git', ['-C', dir, 'config', 'user.name', 'Self Engine E2E']);

  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const appName = "self-engine";\n', 'utf8');

  await execFile('git', ['-C', dir, 'add', '.']);
  await execFile('git', ['-C', dir, 'commit', '-m', 'Initial commit']);
  return dir;
}

describe('@self-engine/mcp-server E2E & Sandbox', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runVerificationCommand runs safely via execFile, enforces timeout, and falls back to local when Podman cannot run', async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'self-engine-sandbox-'));
    tempDirs.push(workDir);
    writeFileSync(path.join(workDir, 'hello.txt'), 'world', 'utf8');

    const okRes = await runVerificationCommand({
      cwd: workDir,
      command: 'node',
      args: ['-e', 'const fs = require("fs"); console.log(fs.readFileSync("hello.txt", "utf8"))'],
      usePodman: false
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.exitCode).toBe(0);
    expect(okRes.runtime).toBe('local');
    expect(okRes.stdout.trim()).toBe('world');
    expect(okRes.durationMs).toBeGreaterThanOrEqual(0);

    const failRes = await runVerificationCommand({
      cwd: workDir,
      command: 'node',
      args: ['-e', 'process.exit(3)'],
      usePodman: false
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.exitCode).toBe(3);
    expect(failRes.runtime).toBe('local');

    const timeoutRes = await runVerificationCommand({
      cwd: workDir,
      command: 'node',
      args: ['-e', 'setTimeout(() => {}, 5000)'],
      timeoutMs: 120,
      usePodman: false
    });
    expect(timeoutRes.ok).toBe(false);

    // With an unreachable/non-existent image, podman mode must cleanly fall back to local execution.
    const fallbackRes = await runVerificationCommand({
      cwd: workDir,
      command: 'node',
      args: ['-e', 'console.log("fallback-ok")'],
      usePodman: true,
      image: 'localhost/nonexistent-offline-image:0.0.0'
    });
    expect(fallbackRes.ok).toBe(true);
    expect(fallbackRes.runtime).toBe('local');
    expect(fallbackRes.stdout.trim()).toBe('fallback-ok');
  });

  it('runs full CTO loop end-to-end against HubServer + LocalBackend + LocalFsStore + live WorkerRunners and merges verified patch', async () => {
    const repoDir = await initTempGitRepo();
    tempDirs.push(repoDir);

    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'self-engine-e2e-data-'));
    tempDirs.push(dataDir);

    const backend = new LocalBackend(path.join(dataDir, 'self-engine.sqlite'));
    const blobStore = new LocalFsStore(dataDir);
    const coordinatorToken = 'e2e-cto-token';

    const hub = new HubServer({
      backend,
      blobStore,
      port: 0,
      host: '127.0.0.1',
      repoRoot: repoDir,
      coordinatorToken,
      dispatchIntervalMs: 50,
      reapIntervalMs: 5000
    });
    const { url: hubUrl } = await hub.start();
    cleanups.push(async () => {
      await hub.stop();
      backend.close();
    });

    const manager = new WorkerRunner({
      hubUrl,
      token: coordinatorToken,
      name: 'mgr-eng',
      department: 'engineering',
      roles: ['manager'],
      tier: 'frontier',
      adapter: new MockAdapter({ subtasksPerPlan: 1, delayMs: 20 }),
      heartbeatIntervalMs: 2000,
      autoReconnect: false
    });

    const engineer = new WorkerRunner({
      hubUrl,
      token: coordinatorToken,
      name: 'eng-1',
      department: 'engineering',
      roles: ['engineer'],
      tier: 'standard',
      adapter: new MockAdapter({
        delayMs: 20,
        customGenerate: (_prompt, ctx) => {
          const targetPath = `src/task_${ctx.task.id}.ts`;
          const safeVar = ctx.task.id.replace(/[^a-zA-Z0-9_]/g, '_');
          return [
            `Summary: Implement ${ctx.task.title}`,
            '```diff',
            `diff --git a/${targetPath} b/${targetPath}`,
            'new file mode 100644',
            '--- /dev/null',
            `+++ b/${targetPath}`,
            '@@ -0,0 +1,2 @@',
            `+// Generated for task ${ctx.task.id}`,
            `+export const task_${safeVar} = '${ctx.task.department}';`,
            '```'
          ].join('\n');
        }
      }),
      heartbeatIntervalMs: 2000,
      autoReconnect: false
    });

    cleanups.push(async () => {
      await Promise.all([manager.stop(), engineer.stop()]);
    });
    await Promise.all([manager.start(), engineer.start()]);

    const mcpServer = createMcpServer({
      hubUrl,
      coordinatorToken,
      repoRoot: repoDir
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);

    const client = new Client({ name: 'e2e-cto-client', version: '1.0.0' });
    await client.connect(clientTransport);
    cleanups.push(async () => {
      await client.close();
      await mcpServer.close();
    });

    // Verify all 17 CTO tools are registered
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual([...EXPECTED_17_TOOLS].sort());

    // 1. swarm_department_create
    const deptRes = parseToolJson<{ department: { name: string } }>(
      await client.callTool({
        name: 'swarm_department_create',
        arguments: {
          name: 'engineering',
          description: 'Core engineering',
          ownedPaths: ['src/**']
        }
      })
    );
    expect(deptRes.department.name).toBe('engineering');

    // 2. swarm_assign_mission
    const missionRes = parseToolJson<{ task: { id: string } }>(
      await client.callTool({
        name: 'swarm_assign_mission',
        arguments: {
          title: 'Add greeting module',
          department: 'engineering',
          brief: 'Generate a greeting module under src/'
        }
      })
    );
    const missionId = missionRes.task.id;

    // 3. swarm_wait for mission decomposition_plan
    const missionWait = parseToolJson<{ completed: boolean; tasks: Array<{ status: string }> }>(
      await client.callTool({
        name: 'swarm_wait',
        arguments: { taskIds: [missionId], timeoutSec: 15, pollIntervalMs: 50 }
      })
    );
    expect(missionWait.completed).toBe(true);
    expect(missionWait.tasks[0].status).toBe('submitted');

    // Approve mission plan so subtask is spawned and queued
    const approveRes = parseToolJson<{ spawnedSubtasks?: Array<{ id: string }> }>(
      await client.callTool({
        name: 'swarm_approve',
        arguments: { taskId: missionId, approved: true, notes: 'Plan looks good' }
      })
    );
    const subtaskId = approveRes.spawnedSubtasks?.[0]?.id;
    expect(subtaskId).toBeTruthy();

    // Wait for engineer to complete subtask
    const subtaskWait = parseToolJson<{ completed: boolean; tasks: Array<{ status: string }> }>(
      await client.callTool({
        name: 'swarm_wait',
        arguments: { taskIds: [subtaskId!], timeoutSec: 15, pollIntervalMs: 50 }
      })
    );
    expect(subtaskWait.completed).toBe(true);
    expect(subtaskWait.tasks[0].status).toBe('submitted');

    // 4. swarm_inspect_deliverable
    const inspected = parseToolJson<{ deliverable: { patch?: string } | null }>(
      await client.callTool({
        name: 'swarm_inspect_deliverable',
        arguments: { taskId: subtaskId! }
      })
    );
    expect(inspected.deliverable?.patch).toContain('diff --git');

    // 5. swarm_apply_worktree
    const applied = parseToolJson<{
      worktreePath: string;
      branch: string;
      touchedPaths: string[];
    }>(
      await client.callTool({
        name: 'swarm_apply_worktree',
        arguments: { taskId: subtaskId! }
      })
    );
    expect(applied.touchedPaths.length).toBe(1);
    const touchedRelPath = applied.touchedPaths[0];
    expect(existsSync(path.join(applied.worktreePath, touchedRelPath))).toBe(true);

    // 6. swarm_run_verification
    const runVerif = parseToolJson<{ ok: boolean; exitCode: number; runtime: string; stdout: string }>(
      await client.callTool({
        name: 'swarm_run_verification',
        arguments: {
          taskId: subtaskId!,
          command: 'node',
          args: [
            '-e',
            `const fs = require('fs'); console.log(fs.readFileSync(${JSON.stringify(touchedRelPath)}, 'utf8').trim())`
          ],
          usePodman: false,
          timeoutMs: 10_000
        }
      })
    );
    expect(runVerif.ok).toBe(true);
    expect(runVerif.exitCode).toBe(0);
    expect(runVerif.runtime).toBe('local');
    expect(runVerif.stdout).toContain(`Generated for task ${subtaskId}`);

    // 7. swarm_verify_result(passed: true, merge: true)
    const verified = parseToolJson<{
      merged: boolean;
      branch: string | null;
      task: { status: string };
    }>(
      await client.callTool({
        name: 'swarm_verify_result',
        arguments: {
          taskId: subtaskId!,
          passed: true,
          merge: true,
          notes: 'E2E sandbox verification passed'
        }
      })
    );
    expect(verified.merged).toBe(true);
    expect(verified.task.status).toBe('verified');

    // Verify the merged file exists in the temp git repo!
    const mergedFilePath = path.join(repoDir, touchedRelPath);
    expect(existsSync(mergedFilePath)).toBe(true);
    expect(readFileSync(mergedFilePath, 'utf8')).toContain(`Generated for task ${subtaskId}`);
  }, 30_000);

  it('syncs swarm_local_tool approvals between MCP and Hub /api/tools/approvals and /api/onemind/needs-you and executes exactly once', async () => {
    const repoDir = await initTempGitRepo('self-engine-mcp-sync-');
    tempDirs.push(repoDir);

    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'self-engine-mcp-sync-data-'));
    tempDirs.push(dataDir);

    const backend = new LocalBackend(path.join(dataDir, 'self-engine.sqlite'));
    const blobStore = new LocalFsStore(dataDir);
    const coordinatorToken = 'mcp-sync-token';

    const hub = new HubServer({
      backend,
      blobStore,
      port: 0,
      host: '127.0.0.1',
      repoRoot: repoDir,
      coordinatorToken,
      dispatchIntervalMs: 100,
      reapIntervalMs: 5000
    });
    const { url: hubUrl } = await hub.start();
    cleanups.push(async () => {
      await hub.stop();
      backend.close();
    });

    const mcpServer = createMcpServer({
      hubUrl,
      coordinatorToken,
      repoRoot: repoDir
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);

    const client = new Client({ name: 'mcp-sync-client', version: '1.0.0' });
    await client.connect(clientTransport);
    cleanups.push(async () => {
      await client.close();
      await mcpServer.close();
    });

    const authHeaders = {
      Authorization: `Bearer ${coordinatorToken}`,
      'Content-Type': 'application/json'
    };

    // Case A: Invoke via swarm_local_tool -> Hub sees in /api/tools/approvals & /api/onemind/needs-you -> approve via swarm_approve_tool
    const logA = path.join(repoDir, 'exec-a.log');
    const invokeA = parseToolJson<{
      status: string;
      approval: { id: string; status: string };
    }>(
      await client.callTool({
        name: 'swarm_local_tool',
        arguments: {
          tool: 'run_command',
          args: {
            command: 'node',
            args: ['-e', `require('fs').appendFileSync(${JSON.stringify(logA)}, 'A\\n')`],
            cwd: repoDir
          },
          reason: 'Verify single execution via MCP approve'
        }
      })
    );
    expect(invokeA.status).toBe('pending_approval');
    expect(existsSync(logA)).toBe(false);

    const hubApprovalsRes = await fetch(`${hubUrl}/api/tools/approvals?status=pending`, {
      headers: authHeaders
    });
    expect(hubApprovalsRes.status).toBe(200);
    const hubApprovals = (await hubApprovalsRes.json()) as {
      approvals: Array<{ id: string }>;
    };
    expect(hubApprovals.approvals.some((a) => a.id === invokeA.approval.id)).toBe(true);

    const hubNeedsRes = await fetch(`${hubUrl}/api/onemind/needs-you?status=pending`, {
      headers: authHeaders
    });
    expect(hubNeedsRes.status).toBe(200);
    const hubNeeds = (await hubNeedsRes.json()) as {
      items: Array<{ id: string; approvalId: string | null }>;
    };
    const needA = hubNeeds.items.find((n) => n.approvalId === invokeA.approval.id);
    expect(needA).toBeDefined();

    // Approve via MCP swarm_approve_tool
    const approveA = parseToolJson<{ approval: { id: string; status: string } }>(
      await client.callTool({
        name: 'swarm_approve_tool',
        arguments: { action: 'approve', id: invokeA.approval.id, note: 'Approved via MCP' }
      })
    );
    expect(approveA.approval.status).toBe('approved');
    expect(readFileSync(logA, 'utf8')).toBe('A\n');

    // Subsequent Hub NeedsYou resolve must reject re-execution (not execute twice)
    const repeatResolveA = await fetch(`${hubUrl}/api/onemind/needs-you/${needA!.id}/resolve`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ approved: true })
    });
    expect(repeatResolveA.status).toBe(400);
    expect(readFileSync(logA, 'utf8')).toBe('A\n');

    // Case B: Invoke via swarm_local_tool -> approve via Hub /api/onemind/needs-you/:id/resolve -> executes once
    const logB = path.join(repoDir, 'exec-b.log');
    const invokeB = parseToolJson<{
      status: string;
      approval: { id: string };
    }>(
      await client.callTool({
        name: 'swarm_local_tool',
        arguments: {
          tool: 'run_command',
          args: {
            command: 'node',
            args: ['-e', `require('fs').appendFileSync(${JSON.stringify(logB)}, 'B\\n')`],
            cwd: repoDir
          },
          reason: 'Verify single execution via Hub NeedsYou resolve'
        }
      })
    );
    expect(invokeB.status).toBe('pending_approval');

    const hubNeedsB = (await (
      await fetch(`${hubUrl}/api/onemind/needs-you?status=pending`, { headers: authHeaders })
    ).json()) as { items: Array<{ id: string; approvalId: string | null }> };
    const needB = hubNeedsB.items.find((n) => n.approvalId === invokeB.approval.id);
    expect(needB).toBeDefined();

    const resolveB = await fetch(`${hubUrl}/api/onemind/needs-you/${needB!.id}/resolve`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ approved: true })
    });
    expect(resolveB.status).toBe(200);
    expect(readFileSync(logB, 'utf8')).toBe('B\n');

    // Repeat approve via MCP must return error and NOT execute again
    const repeatApproveB = await client.callTool({
      name: 'swarm_approve_tool',
      arguments: { action: 'approve', id: invokeB.approval.id }
    });
    expect(repeatApproveB.isError).toBe(true);
    expect(readFileSync(logB, 'utf8')).toBe('B\n');
  });
});
