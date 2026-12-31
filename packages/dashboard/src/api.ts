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
  NeedsYouItemRecord,
  NeedsYouKind,
  NeedsYouStatus,
  OneMindMission,
  OneMindMissionKind,
  OneMindSeat,
  OutputKind,
  ProjectConfig,
  RelaySubmission,
  SeatProvider,
  SeatRoutingDecision,
  SeatSource,
  SeatStatus,
  StageCheckState,
  TaskRecord,
  ToolSafetyDecision,
  ToolTier,
  WorkflowPack,
  WorkflowPackId,
  WorkerProfile,
  WorkerRole
} from '@self-engine/protocol';

const TOKEN_STORAGE_KEY = 'se_auth_token';
const HUB_URL_STORAGE_KEY = 'se_hub_url';

export type DesktopContainerProvider =
  | 'gemini'
  | 'chatgpt'
  | 'claude'
  | 'perplexity'
  | 'notebooklm'
  | 'grok';

export type DesktopContainerStatus =
  | 'ready'
  | 'busy'
  | 'cooldown'
  | 'needs_login'
  | 'error';

export interface DesktopContainerProfile {
  id: string;
  label: string;
  provider: DesktopContainerProvider;
  partition: string;
  url: string;
  detectedTier?: string;
  detectedModel?: string;
  capabilities: string[];
  status: DesktopContainerStatus;
  tierRank: number;
  failureCount: number;
  cooldownUntil: number | null;
  lastUsedAt: number | null;
  lastError?: string;
}

export interface DesktopCreateContainerInput {
  id: string;
  provider: DesktopContainerProvider;
  label?: string;
  url?: string;
  detectedTier?: string;
  detectedModel?: string;
  capabilities?: string[];
  status?: DesktopContainerStatus;
  tierRank?: number;
}

export interface DesktopUpdateContainerPatch {
  label?: string;
  url?: string;
  detectedTier?: string;
  detectedModel?: string;
  capabilities?: string[];
  status?: DesktopContainerStatus;
  tierRank?: number;
  lastError?: string;
}

export interface DesktopContainerTaskCriteria {
  requiredCapabilities?: string[];
  preferredCapabilities?: string[];
  preferredProvider?: DesktopContainerProvider;
}

export interface DesktopPageSnapshot {
  url?: string;
  title?: string;
  bodyText?: string;
  htmlSnippet?: string;
}

export interface DesktopStageChecks {
  loginClear: boolean;
  captchaClear: boolean;
  botCheckClear: boolean;
  readyClear: boolean;
  passedCount: number;
  totalCount: 4;
  label: string;
  reason: 'login_required' | 'captcha_detected' | 'bot_check_detected' | 'manual_review' | null;
  message: string | null;
}

export interface DesktopBridgeTaskRequest {
  taskId: string;
  title?: string;
  persona: string;
  role?: string;
  instructions: string;
  context?: string;
  requiredCapabilities?: string[];
  preferredCapabilities?: string[];
  preferredProvider?: DesktopContainerProvider;
  targetContainerId?: string;
  hubCallbackUrl?: string;
}

export interface DesktopBridgeTaskRecord {
  taskId: string;
  containerId: string;
  provider: DesktopContainerProvider;
  partition: string;
  state: 'staged' | 'running' | 'completed' | 'needs_user_action' | 'failed';
  prompt: string;
  hubCallbackUrl?: string;
  createdAt: number;
  updatedAt: number;
  stagedAt?: number;
  startedAt?: number;
  completedAt?: number;
  actionReason?: 'login_required' | 'captcha_detected' | 'bot_check_detected' | 'manual_review';
  actionMessage?: string;
  deliverable?: string;
  error?: string;
  hubReported?: boolean;
}

export interface DesktopBridgeStatusSummary {
  activeTaskId: string | null;
  state: DesktopBridgeTaskRecord['state'] | 'idle';
  containerId: string | null;
  message: string;
  actionReason?: DesktopBridgeTaskRecord['actionReason'];
}

export interface DesktopOpenSeatLoginResult {
  ok: boolean;
  container: DesktopContainerProfile;
}

export interface DesktopOpenSeatLoginPayload {
  containerId: string;
  partition: string;
  url: string;
}

export interface SelfEngineDesktopBridge {
  hubUrl?: string;
  listContainers?: () => Promise<DesktopContainerProfile[]>;
  createContainer?: (input: DesktopCreateContainerInput) => Promise<DesktopContainerProfile>;
  ensureContainer?: (input: DesktopCreateContainerInput) => Promise<DesktopContainerProfile>;
  updateContainer?: (
    id: string,
    patch: DesktopUpdateContainerPatch
  ) => Promise<DesktopContainerProfile>;
  removeContainer?: (id: string) => Promise<boolean>;
  clearCooldown?: (id: string) => Promise<DesktopContainerProfile>;
  releaseSeat?: (id: string) => Promise<DesktopContainerProfile>;
  openSeatLogin?: (id: string) => Promise<DesktopOpenSeatLoginResult>;
  markSeatReady?: (id: string) => Promise<DesktopContainerProfile>;
  checkSeatStage?: (
    id: string,
    snapshot?: DesktopPageSnapshot
  ) => Promise<DesktopStageChecks>;
  selectBestContainer?: (
    criteria?: DesktopContainerTaskCriteria
  ) => Promise<DesktopContainerProfile | null>;
  stageTask?: (request: DesktopBridgeTaskRequest) => Promise<DesktopBridgeTaskRecord>;
  startTask?: (taskId: string) => Promise<DesktopBridgeTaskRecord>;
  resumeTask?: (taskId: string) => Promise<DesktopBridgeTaskRecord>;
  completeTask?: (taskId: string, deliverable: string) => Promise<DesktopBridgeTaskRecord>;
  failTask?: (taskId: string, errorMessage: string) => Promise<DesktopBridgeTaskRecord>;
  listTasks?: () => Promise<DesktopBridgeTaskRecord[]>;
  listNeedsYou?: () => Promise<DesktopBridgeTaskRecord[]>;
  resolveNeedsYou?: (taskId: string, approved: boolean) => Promise<DesktopBridgeTaskRecord>;
  getBridgeStatus?: () => Promise<DesktopBridgeStatusSummary>;
  reportWebviewSnapshot?: (
    containerId: string,
    snapshot: DesktopPageSnapshot
  ) => Promise<DesktopContainerProfile | null>;
  copyText?: (text: string) => Promise<{ ok: boolean }>;
  onStagePrompt?: (
    listener: (payload: { containerId: string; prompt: string }) => void
  ) => () => void;
  onSubmitPrompt?: (listener: (payload: { containerId: string }) => void) => () => void;
  onOpenSeatLogin?: (listener: (payload: DesktopOpenSeatLoginPayload) => void) => () => void;
}

declare global {
  interface Window {
    selfEngineDesktop?: SelfEngineDesktopBridge;
  }
}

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
    if (raw && raw.trim()) {
      return normalizeHubUrl(raw);
    }
  } catch {
    // ignore storage errors in restricted contexts
  }

  if (DEFAULT_HUB_API_URL) {
    return DEFAULT_HUB_API_URL;
  }

  if (typeof window !== 'undefined' && window.location?.protocol === 'file:') {
    return normalizeHubUrl(window.selfEngineDesktop?.hubUrl || 'http://127.0.0.1:4040');
  }

  return '';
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

// ── One Mind & Scoped Tool APIs ──────────────────────────────────────────────

export interface OneMindStateResponse {
  seats: OneMindSeat[];
  missions: OneMindMission[];
  needsYou: NeedsYouItemRecord[];
  decisionsEnabled: boolean;
}

export interface CreateOneMindSeatPayload {
  id?: string;
  provider: SeatProvider;
  name?: string;
  url?: string;
  capabilities?: string[];
  source?: SeatSource;
  status?: SeatStatus;
  tierRank?: number;
  containerId?: string | null;
}

export interface UpdateOneMindSeatPayload {
  name?: string;
  status?: SeatStatus;
  capabilities?: string[];
  cooldownSec?: number;
  livePreview?: string;
  stagedOverlay?: string;
  containerId?: string | null;
  pageSnapshot?: DesktopPageSnapshot;
}

export interface ScopedApprovalRequestDto {
  id: string;
  tool: string;
  tier: ToolTier;
  args: Record<string, unknown>;
  reason?: string;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  decidedAt?: string;
  note?: string;
  result?: unknown;
}

export function fetchOneMindState(): Promise<OneMindStateResponse> {
  return apiFetch<OneMindStateResponse>('/api/onemind/state');
}

export function fetchOneMindSeats(): Promise<{ seats: OneMindSeat[] }> {
  return apiFetch<{ seats: OneMindSeat[] }>('/api/onemind/seats');
}

export function createOneMindSeat(
  payload: CreateOneMindSeatPayload
): Promise<{ seat: OneMindSeat }> {
  return apiFetch<{ seat: OneMindSeat }>('/api/onemind/seats', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export function updateOneMindSeat(
  seatId: string,
  payload: UpdateOneMindSeatPayload
): Promise<{ seat: OneMindSeat }> {
  return apiFetch<{ seat: OneMindSeat }>(
    `/api/onemind/seats/${encodeURIComponent(seatId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload)
    }
  );
}

export function deleteOneMindSeat(
  seatId: string
): Promise<{ deleted: true; seatId: string }> {
  return apiFetch<{ deleted: true; seatId: string }>(
    `/api/onemind/seats/${encodeURIComponent(seatId)}`,
    {
      method: 'DELETE'
    }
  );
}

export function releaseOneMindSeat(seatId: string): Promise<{ seat: OneMindSeat }> {
  return apiFetch<{ seat: OneMindSeat }>(
    `/api/onemind/seats/${encodeURIComponent(seatId)}/release`,
    {
      method: 'POST',
      body: JSON.stringify({})
    }
  );
}

export function cooldownOneMindSeat(
  seatId: string,
  cooldownSec = 60,
  reason?: string
): Promise<{ seat: OneMindSeat }> {
  return apiFetch<{ seat: OneMindSeat }>(
    `/api/onemind/seats/${encodeURIComponent(seatId)}/cooldown`,
    {
      method: 'POST',
      body: JSON.stringify({ cooldownSec, reason })
    }
  );
}

export function checkOneMindSeatStage(
  seatId: string,
  snapshot?: DesktopPageSnapshot
): Promise<{
  seat: OneMindSeat;
  stageChecks: StageCheckState;
  needsYouItem?: NeedsYouItemRecord;
}> {
  return apiFetch<{
    seat: OneMindSeat;
    stageChecks: StageCheckState;
    needsYouItem?: NeedsYouItemRecord;
  }>(`/api/onemind/seats/${encodeURIComponent(seatId)}/check-stage`, {
    method: 'POST',
    body: JSON.stringify(snapshot ?? {})
  });
}

export function routeOneMindSeat(payload: {
  stepLabel: string;
  requiredCapability: string;
  role: string;
  goal?: string;
  pinnedSeatId?: string | null;
}): Promise<{ decision: SeatRoutingDecision }> {
  return apiFetch<{ decision: SeatRoutingDecision }>('/api/onemind/seats/route', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export function fetchOneMindMissions(): Promise<{ missions: OneMindMission[] }> {
  return apiFetch<{ missions: OneMindMission[] }>('/api/onemind/missions');
}

export function fetchOneMindMission(
  missionId: string
): Promise<{ mission: OneMindMission }> {
  return apiFetch<{ mission: OneMindMission }>(
    `/api/onemind/missions/${encodeURIComponent(missionId)}`
  );
}

export function createOneMindMission(
  goal: string,
  kind?: OneMindMissionKind
): Promise<{
  mission: OneMindMission;
  seats: OneMindSeat[];
  needsYou: NeedsYouItemRecord[];
}> {
  return apiFetch<{
    mission: OneMindMission;
    seats: OneMindSeat[];
    needsYou: NeedsYouItemRecord[];
  }>('/api/onemind/missions', {
    method: 'POST',
    body: JSON.stringify({ goal, ...(kind ? { kind } : {}) })
  });
}

export function advanceOneMindMission(
  missionId: string
): Promise<{
  mission: OneMindMission;
  seats: OneMindSeat[];
  needsYou: NeedsYouItemRecord[];
}> {
  return apiFetch<{
    mission: OneMindMission;
    seats: OneMindSeat[];
    needsYou: NeedsYouItemRecord[];
  }>(`/api/onemind/missions/${encodeURIComponent(missionId)}/advance`, {
    method: 'POST',
    body: JSON.stringify({})
  });
}

export function streamOneMindStep(
  missionId: string,
  stepId: string,
  chunk: string,
  progress?: number
): Promise<{ mission: OneMindMission }> {
  return apiFetch<{ mission: OneMindMission }>(
    `/api/onemind/missions/${encodeURIComponent(missionId)}/stream`,
    {
      method: 'POST',
      body: JSON.stringify({
        stepId,
        chunk,
        ...(progress !== undefined ? { progress } : {})
      })
    }
  );
}

export function setOneMindStepSeat(
  missionId: string,
  stepId: string,
  seatId: string | null
): Promise<{ mission: OneMindMission }> {
  return apiFetch<{ mission: OneMindMission }>(
    `/api/onemind/missions/${encodeURIComponent(missionId)}/steps/${encodeURIComponent(stepId)}/seat`,
    {
      method: 'PATCH',
      body: JSON.stringify({ seatId })
    }
  );
}

export function handoffOneMindMission(
  missionId: string
): Promise<{
  mission: OneMindMission;
  buildMission: OneMindMission;
  swarmTask: TaskRecord;
}> {
  return apiFetch<{
    mission: OneMindMission;
    buildMission: OneMindMission;
    swarmTask: TaskRecord;
  }>(`/api/onemind/missions/${encodeURIComponent(missionId)}/handoff`, {
    method: 'POST',
    body: JSON.stringify({})
  });
}

export function saveOneMindMissionToKb(
  missionId: string
): Promise<{ mission: OneMindMission; brainDoc: BrainDoc }> {
  return apiFetch<{ mission: OneMindMission; brainDoc: BrainDoc }>(
    `/api/onemind/missions/${encodeURIComponent(missionId)}/save-kb`,
    {
      method: 'POST',
      body: JSON.stringify({})
    }
  );
}

export function fetchOneMindNeedsYou(
  status?: NeedsYouStatus | 'all'
): Promise<{ items: NeedsYouItemRecord[] }> {
  const qs = status ? `?status=${encodeURIComponent(status)}` : '';
  return apiFetch<{ items: NeedsYouItemRecord[] }>(`/api/onemind/needs-you${qs}`);
}

export function createOneMindNeed(payload: {
  id?: string;
  kind: NeedsYouKind;
  label: string;
  code?: string | null;
  seatId?: string | null;
  missionId?: string | null;
  stepId?: string | null;
  taskId?: string | null;
  approvalId?: string | null;
  toolName?: string | null;
  toolTier?: ToolTier | null;
  toolArgs?: Record<string, unknown> | null;
}): Promise<{ item: NeedsYouItemRecord }> {
  return apiFetch<{ item: NeedsYouItemRecord }>('/api/onemind/needs-you', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export function resolveOneMindNeed(
  id: string,
  approved: boolean,
  note?: string
): Promise<{ item: NeedsYouItemRecord; seat?: OneMindSeat }> {
  return apiFetch<{ item: NeedsYouItemRecord; seat?: OneMindSeat }>(
    `/api/onemind/needs-you/${encodeURIComponent(id)}/resolve`,
    {
      method: 'POST',
      body: JSON.stringify({ approved, ...(note ? { note } : {}) })
    }
  );
}

export function fetchToolApprovals(
  status?: 'pending' | 'approved' | 'rejected'
): Promise<{ approvals: ScopedApprovalRequestDto[] }> {
  const qs = status ? `?status=${encodeURIComponent(status)}` : '';
  return apiFetch<{ approvals: ScopedApprovalRequestDto[] }>(
    `/api/tools/approvals${qs}`
  );
}

export function invokeScopedTool(
  tool: string,
  args: Record<string, unknown> = {},
  reason?: string
): Promise<{
  status: 'executed' | 'pending_approval';
  tool: string;
  tier: ToolTier;
  result?: unknown;
  approval?: ScopedApprovalRequestDto;
  safetyDecision?: ToolSafetyDecision;
  needsYouItem?: NeedsYouItemRecord;
}> {
  return apiFetch('/api/tools/invoke', {
    method: 'POST',
    body: JSON.stringify({ tool, args, ...(reason ? { reason } : {}) })
  });
}

export function resolveToolApproval(
  approvalId: string,
  approved: boolean,
  note?: string
): Promise<{ approval: ScopedApprovalRequestDto; item?: NeedsYouItemRecord }> {
  return apiFetch<{ approval: ScopedApprovalRequestDto; item?: NeedsYouItemRecord }>(
    `/api/tools/approvals/${encodeURIComponent(approvalId)}/resolve`,
    {
      method: 'POST',
      body: JSON.stringify({ approved, ...(note ? { note } : {}) })
    }
  );
}

export interface DashboardWsHandlers {
  onStatus: (status: 'connecting' | 'ws' | 'offline') => void;
  onEvent: (event: DashboardEventMsg) => void;
  onError?: (message: string) => void;
}

export function buildWsUrl(token: string | null): string {
  const qs = token ? `?token=${encodeURIComponent(token)}` : '';
  const customHub = getHubUrl();
  if (customHub) {
    try {
      const parsed = new URL(customHub);
      const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
      const basePath = parsed.pathname.replace(/\/+$/, '');
      return `${wsProto}//${parsed.host}${basePath}/ws/dashboard${qs}`;
    } catch {
      // fall through to protocol check / window.location
    }
  }
  if (typeof window !== 'undefined' && window.location?.protocol === 'file:') {
    return `ws://127.0.0.1:4040/ws/dashboard${qs}`;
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
