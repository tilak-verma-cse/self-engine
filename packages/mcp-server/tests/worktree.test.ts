import { execFile as execFileCb } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Deliverable, Department, TaskRecord, WorkerProfile } from '@self-engine/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createMcpServer, WorktreeManager } from '../src/index.js';

const execFile = promisify(execFileCb);

const EXPECTED_TOOLS = [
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

async function initTempGitRepo(prefix = 'self-engine-wt-test-'): Promise<string> {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  await execFile('git', ['-C', dir, 'init']);
  await execFile('git', ['-C', dir, 'config', 'user.email', 'test@self-engine.local']);
  await execFile('git', ['-C', dir, 'config', 'user.name', 'Self Engine Test']);

  mkdirSync(path.join(dir, 'src', 'api'), { recursive: true });
  mkdirSync(path.join(dir, 'src', 'other'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'api', 'app.ts'), 'export const version = 1;\n', 'utf8');
  writeFileSync(path.join(dir, 'src', 'other', 'secret.ts'), 'export const secret = "ok";\n', 'utf8');

  await execFile('git', ['-C', dir, 'add', '.']);
  await execFile('git', ['-C', dir, 'commit', '-m', 'Initial commit']);
  return dir;
}

describe('@self-engine/mcp-server WorktreeManager & CTO MCP tools', () => {
  const tempDirs: string[] = [];
  const serversToClose: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (serversToClose.length > 0) {
      const closeFn = serversToClose.pop()!;
      await closeFn().catch(() => {});
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects invalid taskId values before running git', async () => {
    const repoDir = await initTempGitRepo();
    tempDirs.push(repoDir);
    const mgr = new WorktreeManager(repoDir);

    const invalidIds = ['', '../escape', 'dir/slash', 'with space', 'dot.name', 'a'.repeat(65)];
    for (const badId of invalidIds) {
      await expect(mgr.createWorktree(badId)).rejects.toThrow(/Invalid taskId/);
      await expect(mgr.removeWorktree(badId)).rejects.toThrow(/Invalid taskId/);
    }
  });

  it('creates worktree, applies valid patch, inspects diff, verifies command, and removes worktree', async () => {
    const repoDir = await initTempGitRepo();
    tempDirs.push(repoDir);
    const mgr = new WorktreeManager(repoDir);

    const created = await mgr.createWorktree('task_01-valid');
    expect(created.branch).toBe('self-engine/task_01-valid');
    expect(created.worktreePath).toBe(
      path.join(repoDir, '.self-engine', 'worktrees', 'task_01-valid')
    );
    expect(existsSync(created.worktreePath)).toBe(true);

    const validPatch = [
      'diff --git a/src/api/app.ts b/src/api/app.ts',
      '--- a/src/api/app.ts',
      '+++ b/src/api/app.ts',
      '@@ -1 +1 @@',
      '-export const version = 1;',
      '+export const version = 2;'
    ].join('\n');

    const applied = await mgr.applyPatch(created.worktreePath, validPatch, ['src/api/**']);
    expect(applied.applied).toBe(true);
    expect(applied.touchedPaths).toEqual(['src/api/app.ts']);
    expect(applied.diffStat).toContain('src/api/app.ts');

    // Main repo remains untouched while worktree has the change
    expect(readFileSync(path.join(repoDir, 'src', 'api', 'app.ts'), 'utf8')).toContain(
      'version = 1'
    );
    expect(readFileSync(path.join(created.worktreePath, 'src', 'api', 'app.ts'), 'utf8')).toContain(
      'version = 2'
    );

    const inspected = await mgr.inspectDiff(created.worktreePath);
    expect(inspected).toContain('src/api/app.ts');
    expect(inspected).toContain('+export const version = 2;');

    const passVerify = await mgr.verifyWorktree(
      created.worktreePath,
      'node -e "const fs = require(\'fs\'); process.exit(fs.readFileSync(\'src/api/app.ts\', \'utf8\').includes(\'version = 2\') ? 0 : 1)"'
    );
    expect(passVerify.exitCode).toBe(0);

    const failVerify = await mgr.verifyWorktree(
      created.worktreePath,
      'echo "failing check" >&2 && exit 2'
    );
    expect(failVerify.exitCode).toBe(2);
    expect(failVerify.stderr).toContain('failing check');

    await mgr.removeWorktree('task_01-valid');
    expect(existsSync(created.worktreePath)).toBe(false);

    const branches = await execFile('git', ['-C', repoDir, 'branch', '--list', 'self-engine/*']);
    expect(branches.stdout.trim()).toBe('');

    // Removing again is a safe no-op
    await expect(mgr.removeWorktree('task_01-valid')).resolves.toBeUndefined();
  });

  it('rejects path-traversal and out-of-bounds patches before touching git', async () => {
    const repoDir = await initTempGitRepo();
    tempDirs.push(repoDir);
    const mgr = new WorktreeManager(repoDir);

    const created = await mgr.createWorktree('task_02-guard');

    const traversalPatch = [
      'diff --git a/../secrets.txt b/../secrets.txt',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/../secrets.txt',
      '@@ -0,0 +1 @@',
      '+leaked'
    ].join('\n');

    await expect(
      mgr.applyPatch(created.worktreePath, traversalPatch, ['src/api/**'])
    ).rejects.toThrow(/before touching git/);

    const outOfBoundsPatch = [
      'diff --git a/src/other/secret.ts b/src/other/secret.ts',
      '--- a/src/other/secret.ts',
      '+++ b/src/other/secret.ts',
      '@@ -1 +1 @@',
      '-export const secret = "ok";',
      '+export const secret = "pwned";'
    ].join('\n');

    await expect(
      mgr.applyPatch(created.worktreePath, outOfBoundsPatch, ['src/api/**'])
    ).rejects.toThrow(/src\/other\/secret\.ts/);

    const status = await execFile('git', ['-C', created.worktreePath, 'status', '--short']);
    expect(status.stdout.trim()).toBe('');
    expect(readFileSync(path.join(created.worktreePath, 'src', 'other', 'secret.ts'), 'utf8')).toContain(
      '"ok"'
    );
  });

  it('rejects quoted multi-hunk patches, quoted renames, symlink 120000 patches, and .env patches', async () => {
    const repoDir = await initTempGitRepo();
    tempDirs.push(repoDir);
    const mgr = new WorktreeManager(repoDir);

    const created = await mgr.createWorktree('task_03-bypass-guards');

    // 1. Multi-hunk patch: first hunk valid unquoted inside allowedPaths, second hunk quoted outside allowedPaths
    const quotedMultiHunk = [
      'diff --git a/src/api/app.ts b/src/api/app.ts',
      '--- a/src/api/app.ts',
      '+++ b/src/api/app.ts',
      '@@ -1 +1 @@',
      '-export const version = 1;',
      '+export const version = 2;',
      'diff --git "a/src/other/secret.ts" "b/src/other/secret.ts"',
      '--- "a/src/other/secret.ts"',
      '+++ "b/src/other/secret.ts"',
      '@@ -1 +1 @@',
      '-export const secret = "ok";',
      '+export const secret = "bypassed";'
    ].join('\n');

    await expect(
      mgr.applyPatch(created.worktreePath, quotedMultiHunk, ['src/api/**'])
    ).rejects.toThrow(/src\/other\/secret\.ts/);

    // 2. Quoted rename from/to escaping allowedPaths
    const quotedRename = [
      'diff --git "a/src/api/app.ts" "b/src/other/moved.ts"',
      'similarity index 100%',
      'rename from "src/api/app.ts"',
      'rename to "src/other/moved.ts"'
    ].join('\n');

    await expect(
      mgr.applyPatch(created.worktreePath, quotedRename, ['src/api/**'])
    ).rejects.toThrow(/src\/other\/moved\.ts/);

    // 3. Symlink creation (new file mode 120000) inside allowedPaths pointing outside allowedPaths
    const symlinkPatch = [
      'diff --git a/src/api/env-link b/src/api/env-link',
      'new file mode 120000',
      '--- /dev/null',
      '+++ b/src/api/env-link',
      '@@ -0,0 +1 @@',
      '+../../.env',
      '\\ No newline at end of file'
    ].join('\n');

    await expect(
      mgr.applyPatch(created.worktreePath, symlinkPatch, ['src/api/**'])
    ).rejects.toThrow(/120000/);

    // 4. .env patch rejected even with empty allowedPaths
    const envPatch = [
      'diff --git a/.env b/.env',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/.env',
      '@@ -0,0 +1 @@',
      '+SECRET=pwned'
    ].join('\n');

    await expect(
      mgr.applyPatch(created.worktreePath, envPatch, [])
    ).rejects.toThrow(/\.env/);

    const envLocalQuotedPatch = [
      'diff --git "a/src/api/.env.local" "b/src/api/.env.local"',
      'new file mode 100644',
      '--- /dev/null',
      '+++ "b/src/api/.env.local"',
      '@@ -0,0 +1 @@',
      '+SECRET=pwned'
    ].join('\n');

    await expect(
      mgr.applyPatch(created.worktreePath, envLocalQuotedPatch, [])
    ).rejects.toThrow(/\.env\.local/);

    // Confirm worktree remained completely clean across all rejected attempts
    const status = await execFile('git', ['-C', created.worktreePath, 'status', '--short']);
    expect(status.stdout.trim()).toBe('');
    expect(existsSync(path.join(created.worktreePath, 'src', 'api', 'env-link'))).toBe(false);
    expect(existsSync(path.join(created.worktreePath, '.env'))).toBe(false);
    expect(readFileSync(path.join(created.worktreePath, 'src', 'api', 'app.ts'), 'utf8')).toContain(
      'version = 1'
    );
  });

  it('registers all 15 MCP tools and executes swarm_apply_worktree (with dept fallback) and swarm_verify_result', async () => {
    const repoDir = await initTempGitRepo();
    tempDirs.push(repoDir);

    const now = new Date().toISOString();
    const departments: Department[] = [
      {
        id: 'dept-backend',
        projectId: 'proj-1',
        name: 'backend',
        description: 'Backend APIs',
        ownedPaths: ['src/api/**'],
        managerWorkerId: null,
        createdAt: now
      }
    ];
    const workers: WorkerProfile[] = [
      {
        id: 'w-1',
        projectId: 'proj-1',
        name: 'be-eng-1',
        deviceId: 'dev-1',
        ownerLabel: 'local-user',
        ownerEmail: null,
        avatarUrl: null,
        department: 'backend',
        roles: ['engineer'],
        tier: 'standard',
        provider: 'mock',
        model: 'mock-1',
        maxContextTokens: 128000,
        status: 'idle',
        activeTaskId: null,
        cooldownUntil: null,
        passCount: 0,
        failCount: 0,
        consecutiveFailures: 0,
        lastHeartbeatAt: now,
        createdAt: now
      }
    ];

    const goodPatch = [
      'diff --git a/src/api/app.ts b/src/api/app.ts',
      '--- a/src/api/app.ts',
      '+++ b/src/api/app.ts',
      '@@ -1 +1 @@',
      '-export const version = 1;',
      '+export const version = 42;'
    ].join('\n');

    const badPatch = [
      'diff --git a/src/other/secret.ts b/src/other/secret.ts',
      '--- a/src/other/secret.ts',
      '+++ b/src/other/secret.ts',
      '@@ -1 +1 @@',
      '-export const secret = "ok";',
      '+export const secret = "hacked";'
    ].join('\n');

    const goodRef = 'sha256:' + 'a'.repeat(64);
    const badRef = 'sha256:' + 'b'.repeat(64);

    const tasks = new Map<string, TaskRecord>([
      [
        'task-good',
        {
          id: 'task-good',
          projectId: 'proj-1',
          kind: 'subtask',
          parentTaskId: null,
          title: 'Bump API version',
          department: 'backend',
          target: '@role:engineer',
          minTier: 'standard',
          outputKind: 'git_patch',
          brief: 'Bump version to 42',
          brainKeys: [],
          contextBundleRef: null,
          allowedPaths: [], // Intentionally empty to verify fallback to department.ownedPaths
          dependsOnTaskIds: [],
          leaseTtlSec: 120,
          maxRetries: 3,
          status: 'submitted',
          assignedWorkerId: 'w-1',
          leaseExpiresAt: null,
          attemptCount: 1,
          deliverableRef: goodRef,
          verificationNotes: null,
          createdBy: 'cto',
          createdAt: now,
          updatedAt: now
        }
      ],
      [
        'task-bad',
        {
          id: 'task-bad',
          projectId: 'proj-1',
          kind: 'subtask',
          parentTaskId: null,
          title: 'Rogue patch',
          department: 'backend',
          target: '@role:engineer',
          minTier: 'standard',
          outputKind: 'git_patch',
          brief: 'Touch forbidden file',
          brainKeys: [],
          contextBundleRef: null,
          allowedPaths: [],
          dependsOnTaskIds: [],
          leaseTtlSec: 120,
          maxRetries: 3,
          status: 'submitted',
          assignedWorkerId: 'w-1',
          leaseExpiresAt: null,
          attemptCount: 1,
          deliverableRef: badRef,
          verificationNotes: null,
          createdBy: 'cto',
          createdAt: now,
          updatedAt: now
        }
      ]
    ]);

    const blobs = new Map<string, Deliverable>([
      [
        goodRef,
        {
          taskId: 'task-good',
          workerId: 'w-1',
          workerName: 'be-eng-1',
          outputKind: 'git_patch',
          summary: 'Bumped version to 42',
          patch: goodPatch,
          metadata: {},
          createdAt: now
        }
      ],
      [
        badRef,
        {
          taskId: 'task-bad',
          workerId: 'w-1',
          workerName: 'be-eng-1',
          outputKind: 'git_patch',
          summary: 'Bad patch',
          patch: badPatch,
          metadata: {},
          createdAt: now
        }
      ]
    ]);

    const verifyCalls: Array<{ taskId: string; passed: boolean; notes?: string }> = [];

    const stubServer = http.createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer test-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }

      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const bodyStr = Buffer.concat(chunks).toString('utf8');
        const body = bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : {};

        if (req.method === 'GET' && url.pathname === '/api/state') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              project: {
                id: 'proj-1',
                name: 'Test Project',
                governanceMode: 'supervised',
                maxSubtasksPerMission: 10,
                quarantineAfterFailures: 3,
                defaultLeaseTtlSec: 120,
                createdAt: now
              },
              departments,
              workers,
              tasks: Array.from(tasks.values()),
              messages: [],
              brainKeys: []
            })
          );
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/departments') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ departments }));
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/workers') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ workers }));
          return;
        }

        if (req.method === 'GET' && url.pathname.startsWith('/api/tasks/')) {
          const taskId = decodeURIComponent(url.pathname.slice('/api/tasks/'.length));
          const task = tasks.get(taskId);
          if (!task) {
            res.writeHead(404).end(JSON.stringify({ error: 'Not found' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ task }));
          return;
        }

        if (req.method === 'GET' && url.pathname.startsWith('/api/blobs/')) {
          const ref = decodeURIComponent(url.pathname.slice('/api/blobs/'.length));
          const blob = blobs.get(ref);
          if (!blob) {
            res.writeHead(404).end('Not found');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(blob));
          return;
        }

        if (req.method === 'POST' && /^\/api\/tasks\/[^/]+\/verify$/.test(url.pathname)) {
          const taskId = decodeURIComponent(url.pathname.split('/')[3]);
          const task = tasks.get(taskId);
          if (!task) {
            res.writeHead(404).end(JSON.stringify({ error: 'Not found' }));
            return;
          }
          const passed = Boolean(body.passed);
          const notes = typeof body.notes === 'string' ? body.notes : undefined;
          verifyCalls.push({ taskId, passed, notes });
          task.status = passed ? 'verified' : 'rejected';
          task.verificationNotes = notes ?? null;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ task, worker: workers[0], quarantined: false }));
          return;
        }

        res.writeHead(404).end(JSON.stringify({ error: `Unhandled ${req.method} ${url.pathname}` }));
      });
    });

    await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
    const addr = stubServer.address() as { port: number };
    const hubUrl = `http://127.0.0.1:${addr.port}`;
    serversToClose.push(
      () => new Promise<void>((resolve, reject) => stubServer.close((e) => (e ? reject(e) : resolve())))
    );

    const mcpServer = createMcpServer({
      hubUrl,
      coordinatorToken: 'test-token',
      repoRoot: repoDir
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);

    const client = new Client({ name: 'test-cto-client', version: '0.1.0' });
    await client.connect(clientTransport);
    serversToClose.push(async () => {
      await client.close();
      await mcpServer.close();
    });

    // 1. All 15 CTO tools registered
    const listed = await client.listTools();
    const toolNames = listed.tools.map((t) => t.name).sort();
    expect(toolNames).toEqual([...EXPECTED_TOOLS].sort());

    // 2. swarm_status & swarm_roster
    const statusRes = await client.callTool({ name: 'swarm_status', arguments: {} });
    expect(statusRes.isError).not.toBe(true);
    const statusText = (statusRes.content as Array<{ type: string; text: string }>)[0].text;
    expect(JSON.parse(statusText).governanceMode).toBe('supervised');

    const rosterRes = await client.callTool({
      name: 'swarm_roster',
      arguments: { department: 'backend', role: 'engineer' }
    });
    const rosterJson = JSON.parse(
      (rosterRes.content as Array<{ type: string; text: string }>)[0].text
    );
    expect(rosterJson.count).toBe(1);

    // 3. swarm_apply_worktree rejects out-of-bounds patch using dept.ownedPaths fallback BEFORE creating worktree
    const badApplyRes = await client.callTool({
      name: 'swarm_apply_worktree',
      arguments: { taskId: 'task-bad' }
    });
    expect(badApplyRes.isError).toBe(true);
    expect(existsSync(path.join(repoDir, '.self-engine', 'worktrees', 'task-bad'))).toBe(false);

    // 4. swarm_apply_worktree succeeds with dept.ownedPaths fallback
    const goodApplyRes = await client.callTool({
      name: 'swarm_apply_worktree',
      arguments: { taskId: 'task-good' }
    });
    expect(goodApplyRes.isError).not.toBe(true);
    const appliedJson = JSON.parse(
      (goodApplyRes.content as Array<{ type: string; text: string }>)[0].text
    );
    expect(appliedJson.branch).toBe('self-engine/task-good');
    expect(appliedJson.touchedPaths).toEqual(['src/api/app.ts']);
    expect(readFileSync(path.join(appliedJson.worktreePath, 'src', 'api', 'app.ts'), 'utf8')).toContain(
      'version = 42'
    );

    // 5. swarm_verify_result runs command inside worktree and posts /api/tasks/:id/verify
    const verifyRes = await client.callTool({
      name: 'swarm_verify_result',
      arguments: {
        taskId: 'task-good',
        worktreePath: appliedJson.worktreePath,
        command: 'node -e "const fs = require(\'fs\'); process.exit(fs.readFileSync(\'src/api/app.ts\', \'utf8\').includes(\'version = 42\') ? 0 : 1)"'
      }
    });
    expect(verifyRes.isError).not.toBe(true);
    const verifyJson = JSON.parse(
      (verifyRes.content as Array<{ type: string; text: string }>)[0].text
    );
    expect(verifyJson.verification.exitCode).toBe(0);
    expect(verifyJson.task.status).toBe('verified');
    expect(verifyCalls).toHaveLength(1);
    expect(verifyCalls[0]).toMatchObject({ taskId: 'task-good', passed: true });
  });
});
