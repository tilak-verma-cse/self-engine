import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type {
  BoardMessage,
  BoardMessageKind,
  BrainDoc,
  CapabilityTier,
  ContextBundle,
  DashboardEventMsg,
  Deliverable,
  Department,
  GovernanceMode,
  OutputKind,
  ProjectConfig,
  RelaySubmission,
  TaskRecord,
  WorkflowPack,
  WorkflowPackId,
  WorkerProfile,
  WorkerRole
} from '@self-engine/protocol';

const TOKEN_STORAGE_KEY = 'se_auth_token';
const HUB_URL_STORAGE_KEY = 'se_hub_url';

export interface AuthUser {
  id?: string;
  name: string;
  email?: string | null;
  avatarUrl?: string | null;
  provider?: string;
}

export interface AuthMeResponse {
  authenticated: boolean;
  user: AuthUser | null;
}

export interface SwarmStateResponse {
  project: ProjectConfig;
  departments: Department[];
  workers: WorkerProfile[];
  tasks: TaskRecord[];
  messages: BoardMessage[];
  brainKeys: string[];
}

export interface RelayPendingItem {
  task: TaskRecord;
  worker: WorkerProfile;
  compiledPrompt: string;
  contextBundle: ContextBundle;
}

export interface BlobFetchResult {
  ref: string;
  contentType: string;
  rawText: string;
  deliverable: Deliverable | null;
  json: unknown | null;
}

export type WsConnectionStatus = 'ws' | 'http' | 'connecting' | 'offline';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseKey);

let supabaseClient: SupabaseClient | null = null;

export function getSupabaseClient(): SupabaseClient | null {
  if (!isSupabaseConfigured || !supabaseUrl || !supabaseKey) return null;
  if (!supabaseClient) {
    supabaseClient = createClient(supabaseUrl, supabaseKey);
  }
  return supabaseClient;
}

export function getStoredToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setStoredToken(token: string | null): void {
  try {
    if (token) {
      window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      window.localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors in restricted contexts
  }
}

export function normalizeHubUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

const DEFAULT_HUB_API_URL = normalizeHubUrl(
  (import.meta.env.VITE_HUB_API_URL as string | undefined) ?? ''
);

export function getHubUrl(): string {
  try {
    const raw = window.localStorage.getItem(HUB_URL_STORAGE_KEY);
    return raw ? normalizeHubUrl(raw) : DEFAULT_HUB_API_URL;
  } catch {
    return DEFAULT_HUB_API_URL;
  }
}

export function setHubUrl(url: string | null): string {
  const normalized = url ? normalizeHubUrl(url) : '';
  try {
    if (normalized) {
      window.localStorage.setItem(HUB_URL_STORAGE_KEY, normalized);
    } else {
      window.localStorage.removeItem(HUB_URL_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors in restricted contexts
  }
  return normalized;
}

function buildApiUrl(path: string): string {
  const base = getHubUrl();
  if (!base) return path;
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

export function captureOAuthTokenFromUrl(): string | null {
  try {
    const url = new URL(window.location.href);
    const token = url.searchParams.get('token');
    if (token && token.trim()) {
      setStoredToken(token.trim());
      url.searchParams.delete('token');
      const cleaned = `${url.pathname}${url.search}${url.hash}`;
      window.history.replaceState({}, document.title, cleaned);
      return token.trim();
    }
  } catch {
    // ignore URL parse error
  }
  return null;
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const token = getStoredToken();
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const res = await fetch(buildApiUrl(path), {
    ...init,
    headers,
    credentials: 'include'
  });

  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      const text = await res.text();
      if (text) {
        try {
          const parsed = JSON.parse(text) as { error?: string; message?: string };
          msg = parsed.error || parsed.message || text;
        } catch {
          msg = text;
        }
      }
    } catch {
      // ignore read failure
    }
    throw new ApiError(res.status, msg);
  }

  return (await res.json()) as T;
}

export function fetchState(): Promise<SwarmStateResponse> {
  return apiFetch<SwarmStateResponse>('/api/state');
}

export interface ApplyPackResult {
  applied: boolean;
  packId: WorkflowPackId;
  departmentsCreated: string[];
  brainDocsWritten: string[];
}

export function fetchWorkflowPacks(): Promise<{ packs: WorkflowPack[] }> {
  return apiFetch<{ packs: WorkflowPack[] }>('/api/packs');
}

export function applyWorkflowPack(
  packId: WorkflowPackId,
  overwrite = false
): Promise<ApplyPackResult> {
  return apiFetch<ApplyPackResult>('/api/packs/apply', {
    method: 'POST',
    body: JSON.stringify({ packId, overwrite })
  });
}

export function fetchAuthMe(): Promise<AuthMeResponse> {
  return apiFetch<AuthMeResponse>('/api/auth/me');
}

export async function devLogin(name: string, email?: string): Promise<{ token: string; user: AuthUser }> {
  const result = await apiFetch<{ token: string; user: AuthUser }>('/api/auth/dev-login', {
    method: 'POST',
    body: JSON.stringify({ name, email: email || undefined })
  });
  setStoredToken(result.token);
  return result;
}

export function getGoogleAuthUrl(): Promise<{ enabled: boolean; url: string | null }> {
  return apiFetch<{ enabled: boolean; url: string | null }>('/api/auth/google/url');
}

export function setGovernance(payload: {
  mode: GovernanceMode;
  maxSubtasksPerMission?: number;
  quarantineAfterFailures?: number;
  defaultLeaseTtlSec?: number;
}): Promise<{ project: ProjectConfig }> {
  return apiFetch<{ project: ProjectConfig }>('/api/project/governance', {
    method: 'PATCH',
    body: JSON.stringify(payload)
  });
}

export function createDepartment(payload: {
  name: string;
  description?: string;
  ownedPaths?: string[];
  managerWorkerId?: string | null;
}): Promise<{ department: Department }> {
  return apiFetch<{ department: Department }>('/api/departments', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export function createTask(payload: {
  kind: 'mission' | 'subtask';
  title: string;
  department: string;
  target: string;
  minTier?: CapabilityTier;
  outputKind: OutputKind;
  brief: string;
  parentTaskId?: string | null;
  brainKeys?: string[];
  allowedPaths?: string[];
  dependsOnTaskIds?: string[];
  leaseTtlSec?: number;
}): Promise<{ task: TaskRecord }> {
  return apiFetch<{ task: TaskRecord }>('/api/tasks', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export function approveTask(
  taskId: string,
  approved: boolean,
  notes?: string
): Promise<{ task: TaskRecord; spawnedSubtasks?: TaskRecord[] }> {
  return apiFetch<{ task: TaskRecord; spawnedSubtasks?: TaskRecord[] }>(
    `/api/tasks/${encodeURIComponent(taskId)}/approve`,
    {
      method: 'POST',
      body: JSON.stringify({ approved, notes: notes || undefined })
    }
  );
}

export function verifyTask(
  taskId: string,
  passed: boolean,
  notes?: string
): Promise<{ task: TaskRecord; worker?: WorkerProfile | null; quarantined?: boolean }> {
  return apiFetch<{ task: TaskRecord; worker?: WorkerProfile | null; quarantined?: boolean }>(
    `/api/tasks/${encodeURIComponent(taskId)}/verify`,
    {
      method: 'POST',
      body: JSON.stringify({ passed, notes: notes || undefined })
    }
  );
}

export function unquarantineWorker(workerId: string): Promise<{ worker: WorkerProfile }> {
  return apiFetch<{ worker: WorkerProfile }>(
    `/api/workers/${encodeURIComponent(workerId)}/unquarantine`,
    {
      method: 'POST',
      body: JSON.stringify({})
    }
  );
}

export interface RegisterWorkerPayload {
  name: string;
  deviceId?: string;
  ownerLabel?: string;
  ownerEmail?: string | null;
  avatarUrl?: string | null;
  department: string;
  roles: WorkerRole[];
  tier?: CapabilityTier;
  provider: string;
  model?: string;
  maxContextTokens?: number;
}

export function registerWorker(
  payload: RegisterWorkerPayload
): Promise<{ worker: WorkerProfile }> {
  return apiFetch<{ worker: WorkerProfile }>('/api/workers/register', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export function heartbeatWorker(
  workerId: string,
  activeTaskId?: string | null
): Promise<{ worker: WorkerProfile }> {
  return apiFetch<{ worker: WorkerProfile }>(
    `/api/workers/${encodeURIComponent(workerId)}/heartbeat`,
    {
      method: 'POST',
      body: JSON.stringify(activeTaskId !== undefined ? { activeTaskId } : {})
    }
  );
}

export function claimNextTask(workerId: string): Promise<{ task: TaskRecord | null }> {
  return apiFetch<{ task: TaskRecord | null }>(
    `/api/workers/${encodeURIComponent(workerId)}/claim`,
    {
      method: 'POST',
      body: JSON.stringify({})
    }
  );
}

export function fetchTaskDetail(
  taskId: string
): Promise<{ task: TaskRecord; deliverable?: Deliverable | null }> {
  return apiFetch<{ task: TaskRecord; deliverable?: Deliverable | null }>(
    `/api/tasks/${encodeURIComponent(taskId)}`
  );
}

export function fetchBrainDocs(): Promise<{ docs: BrainDoc[] }> {
  return apiFetch<{ docs: BrainDoc[] }>('/api/brain');
}

export function fetchBrainDoc(key: string): Promise<{ doc: BrainDoc }> {
  return apiFetch<{ doc: BrainDoc }>(`/api/brain/${encodeURIComponent(key)}`);
}

export function saveBrainDoc(
  key: string,
  content: string,
  updatedBy?: string
): Promise<{ doc: BrainDoc }> {
  return apiFetch<{ doc: BrainDoc }>(`/api/brain/${encodeURIComponent(key)}`, {
    method: 'PUT',
    body: JSON.stringify({ content, updatedBy })
  });
}

export function fetchBoardMessages(
  room?: string,
  limit = 200
): Promise<{ messages: BoardMessage[] }> {
  const params = new URLSearchParams();
  if (room && room !== 'all') params.set('room', room);
  if (limit) params.set('limit', String(limit));
  const qs = params.toString();
  return apiFetch<{ messages: BoardMessage[] }>(`/api/board${qs ? `?${qs}` : ''}`);
}

export function postBoardMessage(payload: {
  room?: string;
  author: string;
  kind?: BoardMessageKind;
  body: string;
  taskId?: string | null;
  deliverableRef?: string | null;
}): Promise<{ message: BoardMessage }> {
  return apiFetch<{ message: BoardMessage }>('/api/board', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

function isDeliverableObject(val: unknown): val is Deliverable {
  if (!val || typeof val !== 'object') return false;
  const obj = val as Record<string, unknown>;
  return (
    typeof obj.taskId === 'string' &&
    typeof obj.workerId === 'string' &&
    typeof obj.outputKind === 'string' &&
    typeof obj.summary === 'string'
  );
}

export async function fetchBlob(ref: string): Promise<BlobFetchResult> {
  const headers = new Headers();
  const token = getStoredToken();
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  const res = await fetch(buildApiUrl(`/api/blobs/${encodeURIComponent(ref)}`), {
    headers,
    credentials: 'include'
  });
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw new ApiError(res.status, text || `Failed to load blob ${ref}`);
  }
  const contentType = res.headers.get('Content-Type') ?? 'application/octet-stream';
  const rawText = await res.text();
  let json: unknown | null = null;
  let deliverable: Deliverable | null = null;

  const trimmed = rawText.trim();
  if (
    contentType.includes('json') ||
    trimmed.startsWith('{') ||
    trimmed.startsWith('[')
  ) {
    try {
      json = JSON.parse(rawText);
      if (isDeliverableObject(json)) {
        deliverable = json;
      }
    } catch {
      // treat as plain text
    }
  }

  return { ref, contentType, rawText, deliverable, json };
}

export function fetchRelayPending(): Promise<{ items: RelayPendingItem[] }> {
  return apiFetch<{ items: RelayPendingItem[] }>('/api/relay/pending');
}

export function submitRelayResponse(
  payload: RelaySubmission
): Promise<{ ok: boolean; completedDirectly?: boolean; deliverableRef?: string }> {
  return apiFetch<{ ok: boolean; completedDirectly?: boolean; deliverableRef?: string }>(
    '/api/relay/submit',
    {
      method: 'POST',
      body: JSON.stringify(payload)
    }
  );
}

export interface DashboardWsHandlers {
  onStatus: (status: 'connecting' | 'ws' | 'offline') => void;
  onEvent: (event: DashboardEventMsg) => void;
  onError?: (message: string) => void;
}

function buildWsUrl(token: string | null): string {
  const qs = token ? `?token=${encodeURIComponent(token)}` : '';
  const customHub = getHubUrl();
  if (customHub) {
    try {
      const parsed = new URL(customHub);
      const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
      const basePath = parsed.pathname.replace(/\/+$/, '');
      return `${wsProto}//${parsed.host}${basePath}/ws/dashboard${qs}`;
    } catch {
      // fall through to window.location
    }
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws/dashboard${qs}`;
}

export function connectDashboardWs(handlers: DashboardWsHandlers): () => void {
  let closed = false;
  let socket: WebSocket | null = null;
  let reconnectTimer: number | null = null;
  let attempt = 0;
  let hasConnectedOnce = false;

  const openSocket = () => {
    if (closed) return;
    if (attempt === 0) {
      handlers.onStatus('connecting');
    }

    const url = buildWsUrl(getStoredToken());

    try {
      socket = new WebSocket(url);
    } catch {
      scheduleReconnect();
      return;
    }

    socket.onopen = () => {
      if (closed) {
        socket?.close();
        return;
      }
      hasConnectedOnce = true;
      attempt = 0;
      handlers.onStatus('ws');
    };

    socket.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as DashboardEventMsg;
        handlers.onEvent(msg);
      } catch {
        // ignore malformed frames
      }
    };

    socket.onerror = () => {
      // Handled via onclose + HTTP polling fallback in App.tsx
    };

    socket.onclose = () => {
      socket = null;
      if (closed) {
        handlers.onStatus('offline');
        return;
      }
      scheduleReconnect();
    };
  };

  const scheduleReconnect = () => {
    if (closed) return;
    attempt += 1;
    // In serverless deployments (e.g. Vercel) WebSockets are unavailable; fall back to HTTP polling
    if (!hasConnectedOnce && attempt >= 3) {
      handlers.onStatus('offline');
      return;
    }
    if (hasConnectedOnce) {
      handlers.onStatus('connecting');
    }
    const delayMs = Math.min(8000, 500 * Math.pow(1.6, Math.min(attempt, 6)));
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      openSocket();
    }, delayMs);
  };

  openSocket();

  return () => {
    closed = true;
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (socket) {
      socket.close();
      socket = null;
    }
    handlers.onStatus('offline');
  };
}
