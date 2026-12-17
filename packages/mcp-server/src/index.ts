#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  HubClient,
  type ApplyPackResult,
  type CreateDepartmentInput,
  type CreateTaskInput,
  type HubClientOptions,
  type HubStateResponse,
  type PostBoardInput,
  type WorkflowPackId,
  type WorkflowPackSummary
} from './hub-client.js';
import {
  runVerificationCommand,
  type RunVerificationCommandOptions,
  type RunVerificationCommandResult
} from './sandbox.js';
import { createMcpServer, createSwarmHandlers, type CreateMcpServerOptions, type SwarmToolContext } from './server.js';
import {
  TASK_ID_REGEX,
  WorktreeManager,
  isSensitiveRepoPath,
  validateTaskId,
  validateUnifiedDiffStrict,
  type ApplyPatchResult,
  type CreateWorktreeResult,
  type StrictDiffValidationResult,
  type VerifyWorktreeResult
} from './worktree.js';

export {
  HubClient,
  WorktreeManager,
  TASK_ID_REGEX,
  isSensitiveRepoPath,
  validateTaskId,
  validateUnifiedDiffStrict,
  runVerificationCommand,
  createMcpServer,
  createSwarmHandlers
};

export type {
  ApplyPackResult,
  ApplyPatchResult,
  CreateDepartmentInput,
  CreateMcpServerOptions,
  CreateTaskInput,
  CreateWorktreeResult,
  HubClientOptions,
  HubStateResponse,
  PostBoardInput,
  RunVerificationCommandOptions,
  RunVerificationCommandResult,
  StrictDiffValidationResult,
  SwarmToolContext,
  VerifyWorktreeResult,
  WorkflowPackId,
  WorkflowPackSummary
};

export async function startStdioServer(options: CreateMcpServerOptions = {}): Promise<void> {
  const server = createMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[self-engine-mcp] Stdio MCP server connected');
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(entry);
    return selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  startStdioServer().catch((err) => {
    console.error('[self-engine-mcp] Fatal startup error:', err);
    process.exit(1);
  });
}
