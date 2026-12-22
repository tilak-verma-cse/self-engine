#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  CapabilityTierSchema,
  WorkerRoleSchema,
  type CapabilityTier,
  type WorkerRole
} from '@self-engine/protocol';
import { GeminiApiAdapter } from './adapters/gemini-api.js';
import { GeminiCliAdapter } from './adapters/gemini-cli.js';
import { MockAdapter } from './adapters/mock.js';
import { OpenAICompatAdapter } from './adapters/openai-compat.js';
import type { WorkerAdapter } from './adapters/types.js';
import { WebRelayAdapter } from './adapters/web-relay.js';
import { WorkerRunner, type WorkerTransportMode } from './runner.js';

export const AuthDataSchema = z.object({
  hubUrl: z.string().min(1),
  token: z.string().min(1),
  user: z.object({
    id: z.string().optional(),
    name: z.string(),
    email: z.string().nullable().optional(),
    avatarUrl: z.string().nullable().optional()
  })
});
export type AuthData = z.infer<typeof AuthDataSchema>;

export const PROFILE_NAME_REGEX = /^[a-zA-Z0-9._-]+$/;

export function validateProfileName(profile: string): string {
  const trimmed = profile.trim();
  if (!trimmed || !PROFILE_NAME_REGEX.test(trimmed) || trimmed === '.' || trimmed === '..') {
    throw new Error(
      `Invalid profile name "${profile}". Profile names must match /^[a-zA-Z0-9._-]+$/ and cannot be "." or "..".`
    );
  }
  return trimmed;
}

export function getProfilesDir(): string {
  return path.join(os.homedir(), '.self-engine', 'profiles');
}

export function getAuthFilePath(profile?: string): string {
  if (profile !== undefined) {
    const valid = validateProfileName(profile);
    return path.join(getProfilesDir(), `${valid}.json`);
  }
  const override = process.env.SELF_ENGINE_AUTH_FILE?.trim();
  if (override) return override;
  return path.join(os.homedir(), '.self-engine', 'auth.json');
}

function getProfileFlag(flags: Record<string, string | boolean>): string | undefined {
  const raw = flags['profile'];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new Error('Invalid --profile flag: expected a profile name.');
  }
  return validateProfileName(raw);
}

export interface SavedProfileEntry {
  profile: string;
  filePath: string;
  auth: AuthData;
}

export function listSavedProfiles(profilesDir = getProfilesDir()): SavedProfileEntry[] {
  if (!existsSync(profilesDir)) return [];
  const entries = readdirSync(profilesDir, { withFileTypes: true });
  const results: SavedProfileEntry[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const profile = entry.name.slice(0, -'.json'.length);
    if (!PROFILE_NAME_REGEX.test(profile)) continue;
    const filePath = path.join(profilesDir, entry.name);
    const auth = loadAuthData(filePath);
    if (auth) {
      results.push({ profile, filePath, auth });
    }
  }
  return results.sort((a, b) => a.profile.localeCompare(b.profile));
}

export function buildMcpConfigSnippet(options: {
  hubUrl: string;
  token?: string;
  repoRoot: string;
}): {
  mcpServers: {
    'self-engine': {
      command: string;
      args: string[];
      env: Record<string, string>;
    };
  };
} {
  const cliDir = path.dirname(fileURLToPath(import.meta.url));
  const mcpEntry = path.resolve(cliDir, '../../mcp-server/dist/index.js');
  return {
    mcpServers: {
      'self-engine': {
        command: 'node',
        args: [mcpEntry],
        env: {
          SELF_ENGINE_HUB_URL: options.hubUrl.replace(/\/+$/, ''),
          SELF_ENGINE_COORDINATOR_TOKEN: options.token ?? '',
          SELF_ENGINE_REPO_ROOT: path.resolve(options.repoRoot)
        }
      }
    }
  };
}

export function saveAuthData(data: AuthData, filePath = getAuthFilePath()): void {
  const validated = AuthDataSchema.parse(data);
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(filePath, JSON.stringify(validated, null, 2) + '\n', { mode: 0o600 });
  chmodSync(filePath, 0o600);
}

export function loadAuthData(filePath = getAuthFilePath()): AuthData | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf8');
    return AuthDataSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function parseCliArgs(argv: string[]): { command: string | undefined; flags: Record<string, string | boolean> } {
  const [command, ...rest] = argv;
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('--')) continue;
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      const key = arg.slice(2, eqIdx);
      const val = arg.slice(eqIdx + 1);
      flags[key] = val;
    } else {
      const key = arg.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    }
  }
  return { command, flags };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

export function createAdapterFromFlags(
  adapterName: string,
  options: { model?: string; baseUrl?: string; apiKey?: string; hubUrl?: string; token?: string }
): WorkerAdapter {
  switch (adapterName) {
    case 'gemini-api':
      return new GeminiApiAdapter({ apiKey: options.apiKey, model: options.model });
    case 'gemini-cli':
      return new GeminiCliAdapter({ model: options.model });
    case 'openai-compat':
      return new OpenAICompatAdapter({
        baseUrl: options.baseUrl,
        apiKey: options.apiKey,
        model: options.model
      });
    case 'web-relay':
      return new WebRelayAdapter({ hubUrl: options.hubUrl, token: options.token });
    case 'mock':
      return new MockAdapter();
    default:
      throw new Error(
        `Unknown adapter "${adapterName}". Expected one of: gemini-api, gemini-cli, openai-compat, web-relay, mock`
      );
  }
}

async function handleLogin(flags: Record<string, string | boolean>): Promise<void> {
  const profile = getProfileFlag(flags);
  const authFilePath = getAuthFilePath(profile);
  const hubUrl = (
    strFlag(flags, 'hub') ??
    process.env.SELF_ENGINE_HUB_URL ??
    'http://127.0.0.1:4040'
  ).replace(/\/+$/, '');

  const directToken = strFlag(flags, 'token');
  const useGoogle = flags['google'] === true;

  if (directToken) {
    const meRes = await fetch(`${hubUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${directToken}` }
    });
    let user: AuthData['user'] = {
      name: strFlag(flags, 'name') ?? os.userInfo().username,
      email: strFlag(flags, 'email') ?? null
    };
    if (meRes.ok) {
      const me = (await meRes.json()) as { authenticated?: boolean; user?: AuthData['user'] };
      if (me.user?.name) {
        user = me.user;
      }
    }
    const authData: AuthData = { hubUrl, token: directToken, user };
    saveAuthData(authData, authFilePath);
    console.log(`Saved credentials for ${authData.user.name} (${hubUrl}) to ${authFilePath}`);
    return;
  }

  if (useGoogle) {
    const urlRes = await fetch(`${hubUrl}/api/auth/google/url`);
    if (!urlRes.ok) {
      throw new Error(`Failed to fetch Google OAuth URL (HTTP ${urlRes.status})`);
    }
    const payload = (await urlRes.json()) as { enabled?: boolean; url?: string | null };
    if (!payload.enabled || !payload.url) {
      throw new Error('Google OAuth is not enabled on this Hub. Use dev-login or --token instead.');
    }
    console.log('Open this URL in your browser to sign in with Google:');
    console.log(payload.url);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const pastedToken = (await rl.question('Paste the session token from the redirect URL: ')).trim();
      if (!pastedToken) {
        throw new Error('No token entered.');
      }
      const meRes = await fetch(`${hubUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${pastedToken}` }
      });
      if (!meRes.ok) {
        throw new Error(`Failed to verify token (HTTP ${meRes.status})`);
      }
      const me = (await meRes.json()) as { authenticated?: boolean; user?: AuthData['user'] };
      if (!me.authenticated || !me.user) {
        throw new Error('Invalid or expired session token.');
      }
      saveAuthData({ hubUrl, token: pastedToken, user: me.user }, authFilePath);
      console.log(`Logged in as ${me.user.name} (${hubUrl}) -> ${authFilePath}`);
    } finally {
      rl.close();
    }
    return;
  }

  const name = strFlag(flags, 'name') ?? os.userInfo().username ?? 'local-user';
  const email = strFlag(flags, 'email');
  const res = await fetch(`${hubUrl}/api/auth/dev-login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, ...(email ? { email } : {}) })
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Dev login failed (HTTP ${res.status}): ${body}`);
  }
  const json = (await res.json()) as { token?: string; user?: AuthData['user'] };
  if (!json.token || !json.user) {
    throw new Error('Invalid /api/auth/dev-login response');
  }

  saveAuthData({ hubUrl, token: json.token, user: json.user }, authFilePath);
  console.log(`Logged in as ${json.user.name} (${hubUrl}) -> ${authFilePath}`);
}

export interface ResolvedJoinOptions {
  hubUrl: string;
  token?: string;
  adapterName: string;
  provider: string;
  explicitModel?: string;
  model: string;
  department: string;
  name: string;
  deviceId: string;
  roles: WorkerRole[];
  tier: CapabilityTier;
  baseUrl?: string;
  apiKey?: string;
  transport: WorkerTransportMode;
  pollIntervalMs: number;
  saved: AuthData | null;
}

export function resolveJoinOptions(flags: Record<string, string | boolean>): ResolvedJoinOptions {
  const profile = getProfileFlag(flags);
  const saved = loadAuthData(getAuthFilePath(profile));
  const hubUrl = (
    strFlag(flags, 'hub') ??
    process.env.SELF_ENGINE_HUB_URL ??
    saved?.hubUrl ??
    'http://127.0.0.1:4040'
  ).replace(/\/+$/, '');

  const token =
    strFlag(flags, 'token') ??
    process.env.SELF_ENGINE_WORKER_TOKEN ??
    saved?.token;

  const adapterName = strFlag(flags, 'adapter') ?? 'mock';
  const provider = strFlag(flags, 'provider') ?? adapterName;
  const explicitModel = strFlag(flags, 'model');
  const model = explicitModel ?? 'default';
  const department = strFlag(flags, 'department') ?? 'backend';
  const name = strFlag(flags, 'name') ?? `${department}-${adapterName}-${os.hostname()}`;
  const deviceId = strFlag(flags, 'device-id') ?? os.hostname();

  const rolesRaw = strFlag(flags, 'roles') ?? 'engineer';
  const roles: WorkerRole[] = rolesRaw
    .split(',')
    .map((r) => WorkerRoleSchema.parse(r.trim()));

  const tier: CapabilityTier = CapabilityTierSchema.parse(strFlag(flags, 'tier') ?? 'standard');

  const transportRaw = strFlag(flags, 'transport') ?? 'auto';
  if (transportRaw !== 'auto' && transportRaw !== 'ws' && transportRaw !== 'http') {
    throw new Error(`Invalid --transport "${transportRaw}". Expected one of: auto, ws, http`);
  }
  const pollMsRaw = strFlag(flags, 'poll-ms');
  let pollIntervalMs = 2500;
  if (pollMsRaw !== undefined) {
    const parsed = Number(pollMsRaw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(`Invalid --poll-ms "${pollMsRaw}". Expected a positive number of milliseconds.`);
    }
    pollIntervalMs = Math.floor(parsed);
  }

  return {
    hubUrl,
    token,
    adapterName,
    provider,
    explicitModel,
    model,
    department,
    name,
    deviceId,
    roles,
    tier,
    baseUrl: strFlag(flags, 'base-url'),
    apiKey: strFlag(flags, 'api-key'),
    transport: transportRaw,
    pollIntervalMs,
    saved
  };
}

async function handleJoin(flags: Record<string, string | boolean>): Promise<void> {
  const opts = resolveJoinOptions(flags);

  const adapter = createAdapterFromFlags(opts.adapterName, {
    model: opts.explicitModel,
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
    hubUrl: opts.hubUrl,
    token: opts.token
  });

  const runner = new WorkerRunner({
    hubUrl: opts.hubUrl,
    token: opts.token,
    name: opts.name,
    deviceId: opts.deviceId,
    ownerLabel: opts.saved?.user.name ?? os.userInfo().username ?? 'local-user',
    ownerEmail: opts.saved?.user.email ?? null,
    avatarUrl: opts.saved?.user.avatarUrl ?? null,
    department: opts.department,
    roles: opts.roles,
    tier: opts.tier,
    provider: opts.provider,
    model: opts.model,
    adapter,
    transport: opts.transport,
    pollIntervalMs: opts.pollIntervalMs,
    onRegistered: (w) => {
      console.log(
        `[worker] registered id=${w.id} name=${w.name} dept=${w.department} roles=${w.roles.join(',')} tier=${w.tier} provider=${w.provider} transport=${runner.transportMode}`
      );
    },
    onTaskStart: (t) => {
      console.log(`[worker] started task=${t.id} (${t.outputKind}) "${t.title}"`);
    },
    onTaskComplete: (t, ref) => {
      console.log(`[worker] completed task=${t.id} deliverable=${ref}`);
    },
    onTaskFail: (t, reason) => {
      console.error(`[worker] failed task=${t.id}: ${reason}`);
    },
    onCooldown: (t, retryAfterSec, reason) => {
      console.warn(`[worker] cooldown task=${t.id} retryAfter=${retryAfterSec}s (${reason})`);
    },
    onError: (err) => {
      console.error(`[worker] error: ${err.message}`);
    }
  });

  const shutdown = async (): Promise<void> => {
    console.log('[worker] shutting down...');
    await runner.stop();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());

  await runner.start();
}

function handleProfiles(): void {
  const profiles = listSavedProfiles();
  if (profiles.length === 0) {
    console.log(`No saved profiles found in ${getProfilesDir()}`);
  } else {
    for (const entry of profiles) {
      const userLabel = entry.auth.user.email
        ? `${entry.auth.user.name} <${entry.auth.user.email}>`
        : entry.auth.user.name;
      console.log(`${entry.profile}\t${userLabel}\t${entry.auth.hubUrl}`);
    }
  }
  const legacyPath = getAuthFilePath();
  const legacy = loadAuthData(legacyPath);
  if (legacy) {
    const userLabel = legacy.user.email
      ? `${legacy.user.name} <${legacy.user.email}>`
      : legacy.user.name;
    console.log(`(legacy auth.json)\t${userLabel}\t${legacy.hubUrl}`);
  }
}

function handleMcpConfig(flags: Record<string, string | boolean>): void {
  const profile = getProfileFlag(flags);
  const saved = loadAuthData(getAuthFilePath(profile));
  const hubUrl = (
    strFlag(flags, 'hub') ??
    process.env.SELF_ENGINE_HUB_URL ??
    saved?.hubUrl ??
    'http://127.0.0.1:4040'
  ).replace(/\/+$/, '');
  const token =
    strFlag(flags, 'token') ??
    process.env.SELF_ENGINE_COORDINATOR_TOKEN ??
    saved?.token ??
    '';
  const repoRoot =
    strFlag(flags, 'repo') ??
    process.env.SELF_ENGINE_REPO_ROOT ??
    process.cwd();

  const snippet = buildMcpConfigSnippet({ hubUrl, token, repoRoot });
  console.log(JSON.stringify(snippet, null, 2));
}

function printUsage(): void {
  console.log(
    [
      'Usage: self-engine-worker <command> [options]',
      '',
      'Commands:',
      '  login       [--profile <name>] [--hub <url>] [--name <name>] [--email <email>] [--google] [--token <token>]',
      '  join        [--profile <name>] [--hub <url>] [--token <token>] [--name <name>] [--department <dept>]',
      '              [--roles engineer,qa] [--tier light|standard|frontier]',
      '              [--adapter gemini-api|gemini-cli|openai-compat|web-relay|mock]',
      '              [--provider <provider>] [--model <model>] [--base-url <url>] [--api-key <key>]',
      '              [--transport auto|ws|http] [--poll-ms <ms>]',
      '  profiles    List saved credential profiles in ~/.self-engine/profiles/',
      '  mcp-config  [--profile <name>] [--hub <url>] [--token <token>] [--repo <path>]'
    ].join('\n')
  );
}

export async function runCli(argv: string[]): Promise<void> {
  const { command, flags } = parseCliArgs(argv);
  if (command === 'login') {
    await handleLogin(flags);
    return;
  }
  if (command === 'join') {
    await handleJoin(flags);
    return;
  }
  if (command === 'profiles') {
    handleProfiles();
    return;
  }
  if (command === 'mcp-config') {
    handleMcpConfig(flags);
    return;
  }
  printUsage();
  if (command && command !== '--help' && command !== '-h') {
    process.exitCode = 1;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
