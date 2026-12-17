#!/usr/bin/env node
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { createBlobStore, type BlobStore } from '@self-engine/storage';
import { WorkflowPackIdSchema, type WorkflowPackId } from '@self-engine/protocol';
import { LocalBackend } from './local-backend.js';
import { SupabaseBackend } from '../supabase/supabase-backend.js';
import { HubServer } from '../server.js';
import type { SwarmBackend } from '../types.js';

function parseArgs(argv: string[]): { command: string; flags: Record<string, string> } {
  const args = argv.slice(2);
  let command = 'start';
  const flags: Record<string, string> = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--') && i === 0) {
      command = arg;
      continue;
    }
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = 'true';
      }
    }
  }
  return { command, flags };
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv);
  if (command !== 'start') {
    console.error(`Unknown command "${command}". Usage: self-engine-hub start [--port 4040] [--data-dir .self-engine/hub-data] [--repo-root .] [--pack software-company|discovery-lab]`);
    process.exit(1);
  }

  const packFlag = flags.pack ?? process.env.SELF_ENGINE_PACK;
  let initialPackId: WorkflowPackId | null = null;
  if (packFlag) {
    const parsedPack = WorkflowPackIdSchema.safeParse(packFlag);
    if (!parsedPack.success) {
      throw new Error(
        `Invalid --pack "${packFlag}". Expected "software-company" or "discovery-lab".`
      );
    }
    initialPackId = parsedPack.data;
  }

  const port = Number(flags.port ?? process.env.PORT ?? '4040');
  const host = flags.host ?? process.env.HOST ?? '127.0.0.1';
  const dataDir = path.resolve(
    flags['data-dir'] ?? process.env.SELF_ENGINE_DATA_DIR ?? '.self-engine/hub-data'
  );
  const repoRoot = path.resolve(
    flags['repo-root'] ?? process.env.SELF_ENGINE_REPO_ROOT ?? '.'
  );
  const dashboardDistDir =
    flags['dashboard-dist'] ?? process.env.SELF_ENGINE_DASHBOARD_DIST ?? undefined;

  const backendMode =
    flags.mode ??
    process.env.SELF_ENGINE_BACKEND ??
    (process.env.SUPABASE_URL && (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_PUBLISHABLE_KEY)
      ? 'supabase'
      : 'local');

  let backend: SwarmBackend;
  let blobStore: BlobStore;

  if (backendMode === 'supabase') {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_PUBLISHABLE_KEY;
    if (!url || !key) {
      throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY or SUPABASE_PUBLISHABLE_KEY are required for supabase mode');
    }
    const client = createClient(url, key);
    backend = new SupabaseBackend(client);

    const blobMode = flags['blob-store'] ?? process.env.SELF_ENGINE_BLOB_STORE ?? 'supabase';
    if (blobMode === 'gdrive') {
      const folderId = process.env.GDRIVE_FOLDER_ID ?? '';
      const token = process.env.GDRIVE_ACCESS_TOKEN ?? '';
      blobStore = createBlobStore({
        kind: 'gdrive',
        folderId,
        getAccessToken: () => token
      });
    } else if (blobMode === 'local') {
      blobStore = createBlobStore({ kind: 'local', rootDir: dataDir });
    } else {
      blobStore = createBlobStore({ kind: 'supabase', client });
    }
  } else {
    const dbPath = path.join(dataDir, 'self-engine.sqlite');
    backend = new LocalBackend(dbPath);
    const blobMode = flags['blob-store'] ?? process.env.SELF_ENGINE_BLOB_STORE ?? 'local';
    if (blobMode === 'gdrive') {
      const folderId = process.env.GDRIVE_FOLDER_ID ?? '';
      const token = process.env.GDRIVE_ACCESS_TOKEN ?? '';
      blobStore = createBlobStore({
        kind: 'gdrive',
        folderId,
        getAccessToken: () => token
      });
    } else {
      blobStore = createBlobStore({ kind: 'local', rootDir: dataDir });
    }
  }

  const hub = new HubServer({
    backend,
    blobStore,
    port,
    host,
    repoRoot,
    dashboardDistDir
  });

  const { url } = await hub.start();
  console.log(
    `[self-engine-hub] listening on ${url} (mode=${backend.mode}, blob=${blobStore.kind}, repoRoot=${repoRoot})`
  );

  if (initialPackId) {
    const packResult = await hub.applyWorkflowPack(initialPackId);
    console.log(
      `[self-engine-hub] bootstrapped pack=${packResult.packId} (departmentsCreated=${packResult.departmentsCreated.length}, brainDocsWritten=${packResult.brainDocsWritten.length})`
    );
  }

  const shutdown = async () => {
    console.log('[self-engine-hub] shutting down...');
    await hub.stop();
    await backend.close?.();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('[self-engine-hub] fatal error:', err);
  process.exit(1);
});
