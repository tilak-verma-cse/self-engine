import { mkdirSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createClient } from '@supabase/supabase-js';
import {
  HubServer,
  LocalBackend,
  SupabaseBackend,
  type AuthUser,
  type SwarmBackend
} from '@self-engine/backend';
import { createBlobStore, type BlobStore } from '@self-engine/storage';

const LOCAL_DATA_DIR = '/tmp/self-engine';
const LOCAL_DB_PATH = '/tmp/self-engine/self-engine.sqlite';

let hubPromise: Promise<HubServer> | null = null;

async function createHubServer(): Promise<HubServer> {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_PUBLISHABLE_KEY;

  let backend: SwarmBackend;
  let blobStore: BlobStore;
  let verifyExternalToken: ((token: string) => Promise<AuthUser | null>) | undefined;

  if (supabaseUrl && supabaseKey) {
    const client = createClient(supabaseUrl, supabaseKey);
    backend = new SupabaseBackend(client);
    blobStore = createBlobStore({ kind: 'supabase', client });
    verifyExternalToken = async (token: string): Promise<AuthUser | null> => {
      try {
        const { data, error } = await client.auth.getUser(token);
        if (error || !data.user) return null;
        const meta = data.user.user_metadata as Record<string, unknown> | undefined;
        return {
          id: data.user.id,
          name:
            (typeof meta?.full_name === 'string' && meta.full_name) ||
            (typeof meta?.name === 'string' && meta.name) ||
            data.user.email ||
            'Google User',
          email: data.user.email ?? null,
          avatarUrl: typeof meta?.avatar_url === 'string' ? meta.avatar_url : null,
          provider: 'google'
        };
      } catch {
        return null;
      }
    };
  } else {
    mkdirSync(LOCAL_DATA_DIR, { recursive: true });
    backend = new LocalBackend(LOCAL_DB_PATH);
    blobStore = createBlobStore({ kind: 'local', rootDir: LOCAL_DATA_DIR });
  }

  const hub = new HubServer({ backend, blobStore, verifyExternalToken });
  await backend.ensureDefaultProject();

  const existingDepts = await backend.listDepartments();
  if (existingDepts.length === 0) {
    await hub.applyWorkflowPack('software-company');
  }

  return hub;
}

function getHubServer(): Promise<HubServer> {
  if (!hubPromise) {
    hubPromise = createHubServer().catch((err) => {
      hubPromise = null;
      throw err;
    });
  }
  return hubPromise;
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const hub = await getHubServer();
  await hub.handleHttpRequest(req, res);
}
