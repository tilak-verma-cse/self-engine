import { execFile as execFileCb } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createMcpServer } from '../src/server.js';
import { ToolBridge } from '../src/tool-bridge.js';

const execFile = promisify(execFileCb);

async function initTempRepo(): Promise<string> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'self-engine-bridge-'));
  await execFile('git', ['-C', dir, 'init']);
  await execFile('git', ['-C', dir, 'config', 'user.email', 'test@self-engine.local']);
  await execFile('git', ['-C', dir, 'config', 'user.name', 'Self Engine Test']);

  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'hello.ts'), 'export const greeting = "hello world";\n', 'utf8');
  writeFileSync(path.join(dir, 'README.md'), '# Test Repo\nSearchableNeedle line\n', 'utf8');

  await execFile('git', ['-C', dir, 'add', '.']);
  await execFile('git', ['-C', dir, 'commit', '-m', 'Initial commit']);
  return dir;
}

describe('ToolBridge', () => {
  const tempDirs: string[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!().catch(() => {});
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('blocks path traversal, outside roots, and symlink escapes', async () => {
    const repoDir = await initTempRepo();
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), 'self-engine-outside-'));
    tempDirs.push(repoDir, outsideDir);

    const secretFile = path.join(outsideDir, 'secret.txt');
    writeFileSync(secretFile, 'top-secret', 'utf8');

    const linkPath = path.join(repoDir, 'escape-link.txt');
    symlinkSync(secretFile, linkPath);

    const bridge = new ToolBridge({ allowedRoots: [repoDir] });

    await expect(
      bridge.invoke('read_file', { path: path.join(repoDir, '..', path.basename(outsideDir), 'secret.txt') })
    ).rejects.toThrow(/outside allowedRoots/);

    await expect(bridge.invoke('read_file', { path: secretFile })).rejects.toThrow(
      /outside allowedRoots/
    );

    await expect(bridge.invoke('read_file', { path: linkPath })).rejects.toThrow(
      /outside allowedRoots/
    );

    await expect(
      bridge.invoke('write_file', {
        path: path.join(repoDir, '..', 'escape-write.txt'),
        content: 'pwned'
      })
    ).rejects.toThrow(/outside allowedRoots/);

    await expect(
      bridge.invoke('run_command', { cwd: outsideDir, command: 'pwd' })
    ).rejects.toThrow(/outside allowedRoots/);

    await expect(
      bridge.invoke('git_diff', { cwd: repoDir, path: '../outside.txt' })
    ).rejects.toThrow(/outside allowedRoots/);

    // Traversal attempts must never enter the approval queue
    expect(bridge.listApprovals()).toHaveLength(0);
  });

  it('auto-executes read-tier tools within allowedRoots', async () => {
    const repoDir = await initTempRepo();
    tempDirs.push(repoDir);
    const bridge = new ToolBridge({ allowedRoots: [repoDir] });

    const listRes = await bridge.invoke('list_files', { path: repoDir, depth: 2, limit: 20 });
    expect(listRes.status).toBe('executed');
    expect(listRes.tier).toBe('read');
    const listData = listRes.result as { entries: Array<{ path: string; type: string }> };
    expect(listData.entries.some((e) => e.path === 'README.md' && e.type === 'file')).toBe(true);
    expect(listData.entries.some((e) => e.path === path.join('src', 'hello.ts'))).toBe(true);

    const readRes = await bridge.invoke('read_file', {
      path: path.join(repoDir, 'src', 'hello.ts'),
      maxBytes: 12
    });
    expect(readRes.status).toBe('executed');
    const readData = readRes.result as { content: string; truncated: boolean };
    expect(readData.truncated).toBe(true);
    expect(readData.content).toBe('export const');

    const searchRes = await bridge.invoke('search_files', {
      path: repoDir,
      query: 'SearchableNeedle',
      maxMatches: 5
    });
    expect(searchRes.status).toBe('executed');
    const searchData = searchRes.result as { matches: Array<{ path: string; line: number }> };
    expect(searchData.matches).toHaveLength(1);
    expect(searchData.matches[0]).toMatchObject({ path: 'README.md', line: 2 });

    // Modify file to test git_status and git_diff
    writeFileSync(path.join(repoDir, 'src', 'hello.ts'), 'export const greeting = "updated";\n', 'utf8');

    const statusRes = await bridge.invoke('git_status', { cwd: repoDir });
    expect(statusRes.status).toBe('executed');
    const statusData = statusRes.result as { clean: boolean; output: string };
    expect(statusData.clean).toBe(false);
    expect(statusData.output).toContain('src/hello.ts');

    const diffRes = await bridge.invoke('git_diff', { cwd: repoDir, path: 'src/hello.ts' });
    expect(diffRes.status).toBe('executed');
    const diffData = diffRes.result as { diff: string };
    expect(diffData.diff).toContain('-export const greeting = "hello world";');
    expect(diffData.diff).toContain('+export const greeting = "updated";');

    expect(bridge.listApprovals()).toHaveLength(0);
  });

  it('gates write and exec tools behind approval and executes on approve(id)', async () => {
    const repoDir = await initTempRepo();
    tempDirs.push(repoDir);
    const bridge = new ToolBridge({ allowedRoots: [repoDir] });

    const targetFile = path.join(repoDir, 'notes', 'approved.txt');

    // 1. write_file queued as pending
    const writeReq = await bridge.invoke(
      'write_file',
      { path: targetFile, content: 'approved content\n' },
      'Save generated notes'
    );
    expect(writeReq.status).toBe('pending_approval');
    expect(writeReq.tier).toBe('write');
    expect(writeReq.approval?.status).toBe('pending');
    expect(existsSync(targetFile)).toBe(false);

    // 2. run_command queued as pending
    const cmdReq = await bridge.invoke(
      'run_command',
      { cwd: repoDir, command: process.execPath, args: ['-e', 'console.log("ok-cmd")'] },
      'Run quick check'
    );
    expect(cmdReq.status).toBe('pending_approval');
    expect(cmdReq.tier).toBe('exec');

    // 3. git_commit queued as pending
    const commitReq = await bridge.invoke(
      'git_commit',
      { cwd: repoDir, message: 'feat: add approved notes' },
      'Commit approved notes'
    );
    expect(commitReq.status).toBe('pending_approval');
    expect(commitReq.tier).toBe('write');

    expect(bridge.listApprovals('pending')).toHaveLength(3);

    // Approve write_file -> executes and creates file
    const approvedWrite = await bridge.approve(writeReq.approval!.id);
    expect(approvedWrite.status).toBe('approved');
    expect(approvedWrite.decidedAt).toBeTruthy();
    expect(readFileSync(targetFile, 'utf8')).toBe('approved content\n');

    // Approve run_command -> executes command
    const approvedCmd = await bridge.approve(cmdReq.approval!.id);
    expect(approvedCmd.status).toBe('approved');
    const cmdResult = approvedCmd.result as { exitCode: number; stdout: string };
    expect(cmdResult.exitCode).toBe(0);
    expect(cmdResult.stdout.trim()).toBe('ok-cmd');

    // Approve git_commit -> commits notes/approved.txt
    const approvedCommit = await bridge.approve(commitReq.approval!.id);
    expect(approvedCommit.status).toBe('approved');
    const log = await execFile('git', ['-C', repoDir, 'log', '-1', '--pretty=%s']);
    expect(log.stdout.trim()).toBe('feat: add approved notes');

    expect(bridge.listApprovals('pending')).toHaveLength(0);
    expect(bridge.listApprovals('approved')).toHaveLength(3);
  });

  it('prevents execution when reject(id) is called', async () => {
    const repoDir = await initTempRepo();
    tempDirs.push(repoDir);
    const bridge = new ToolBridge({ allowedRoots: [repoDir] });

    const targetFile = path.join(repoDir, 'rejected.txt');
    const queued = await bridge.invoke(
      'write_file',
      { path: targetFile, content: 'should never exist' },
      'Unwanted write'
    );
    expect(queued.status).toBe('pending_approval');

    const rejected = bridge.reject(queued.approval!.id, 'Not needed');
    expect(rejected.status).toBe('rejected');
    expect(rejected.note).toBe('Not needed');
    expect(rejected.decidedAt).toBeTruthy();
    expect(existsSync(targetFile)).toBe(false);

    await expect(bridge.approve(queued.approval!.id)).rejects.toThrow(/already rejected/);
  });

  it('auto-executes pre-approved write/exec tools', async () => {
    const repoDir = await initTempRepo();
    tempDirs.push(repoDir);
    const bridge = new ToolBridge({
      allowedRoots: [repoDir],
      preApprovedTools: ['write_file']
    });

    const targetFile = path.join(repoDir, 'preapproved.txt');
    const res = await bridge.invoke('write_file', { path: targetFile, content: 'auto-ok' });
    expect(res.status).toBe('executed');
    expect(readFileSync(targetFile, 'utf8')).toBe('auto-ok');
  });

  it('wires swarm_local_tool and swarm_approve_tool into MCP server', async () => {
    const repoDir = await initTempRepo();
    tempDirs.push(repoDir);

    const mcpServer = createMcpServer({
      hubUrl: 'http://127.0.0.1:9',
      coordinatorToken: 'test-token',
      repoRoot: repoDir,
      allowedRoots: [repoDir]
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);

    const client = new Client({ name: 'test-bridge-client', version: '0.1.0' });
    await client.connect(clientTransport);
    closers.push(async () => {
      await client.close();
      await mcpServer.close();
    });

    const targetFile = path.join(repoDir, 'via-mcp.txt');
    const invokeRes = await client.callTool({
      name: 'swarm_local_tool',
      arguments: {
        tool: 'write_file',
        args: { path: targetFile, content: 'hello mcp' },
        reason: 'Create test file'
      }
    });
    expect(invokeRes.isError).not.toBe(true);
    const invokePayload = JSON.parse(
      (invokeRes.content as Array<{ type: string; text: string }>)[0].text
    );
    expect(invokePayload.status).toBe('pending_approval');

    const listRes = await client.callTool({
      name: 'swarm_approve_tool',
      arguments: { action: 'list', status: 'pending' }
    });
    const listPayload = JSON.parse(
      (listRes.content as Array<{ type: string; text: string }>)[0].text
    );
    expect(listPayload.count).toBe(1);

    const approveRes = await client.callTool({
      name: 'swarm_approve_tool',
      arguments: { action: 'approve', id: invokePayload.approval.id }
    });
    expect(approveRes.isError).not.toBe(true);
    expect(readFileSync(targetFile, 'utf8')).toBe('hello mcp');
  });
});
