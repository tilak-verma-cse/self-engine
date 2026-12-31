import type {
  BoardMessage,
  BoardMessageKind,
  BrainDoc,
  CapabilityTier,
  Deliverable,
  Department,
  GovernanceMode,
  NeedsYouItemRecord,
  NeedsYouKind,
  OneMindSeat,
  OutputKind,
  ProjectConfig,
  TaskKind,
  TaskRecord,
  TaskStatus,
  ToolSafetyDecision,
  ToolTier,
  WorkerProfile
} from '@self-engine/protocol';

export interface HubStateResponse {
  project: ProjectConfig;
  departments: Department[];
  workers: WorkerProfile[];
  tasks: TaskRecord[];
  messages: BoardMessage[];
  brainKeys: string[];
}

export interface CreateDepartmentInput {
  name: string;
  description?: string;
  ownedPaths?: string[];
  managerWorkerId?: string | null;
}

export interface CreateTaskInput {
  kind: TaskKind;
  parentTaskId?: string | null;
  title: string;
  department: string;
  target: string;
  minTier?: CapabilityTier;
  outputKind: OutputKind;
  brief: string;
  brainKeys?: string[];
  allowedPaths?: string[];
  dependsOnTaskIds?: string[];
  leaseTtlSec?: number;
  maxRetries?: number;
  createdBy?: string;
}

export interface PostBoardInput {
  room?: string;
  author: string;
  kind?: BoardMessageKind;
  body: string;
  taskId?: string | null;
  deliverableRef?: string | null;
}

export interface HubClientOptions {
  baseUrl?: string;
  token?: string;
}

export type WorkflowPackId = 'software-company' | 'discovery-lab';

export interface WorkflowPackSummary {
  id: WorkflowPackId;
  name: string;
  description: string;
  departments: Array<{
    name: string;
    description: string;
    ownedPaths: string[];
  }>;
  brainTemplates: Record<string, string>;
}

export interface ApplyPackResult {
  applied: boolean;
  packId: WorkflowPackId;
  departmentsCreated: string[];
  brainDocsWritten: string[];
}

export interface EnqueueNeedInput {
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
}

export interface HubToolInvokeResponse {
  status: 'executed' | 'pending_approval';
  tool: string;
  tier: ToolTier;
  result?: unknown;
  approval?: {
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
  };
  safetyDecision?: ToolSafetyDecision;
  needsYouItem?: NeedsYouItemRecord;
}

export class HubApiError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'HubApiError';
  }
}

export class HubClient {
  readonly baseUrl: string;
  private readonly token?: string;

  constructor(options: HubClientOptions = {}) {
    const rawUrl = options.baseUrl ?? process.env.SELF_ENGINE_HUB_URL ?? 'http://127.0.0.1:4040';
    this.baseUrl = rawUrl.replace(/\/+$/, '');
    const tok = options.token ?? process.env.SELF_ENGINE_COORDINATOR_TOKEN;
    this.token = tok && tok.trim().length > 0 ? tok.trim() : undefined;
  }

  private buildHeaders(hasJsonBody: boolean): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.token) {
      headers['Authorization'] = `Bearer ${this.token}`;
    }
    if (hasJsonBody) {
      headers['Content-Type'] = 'application/json';
    }
    return headers;
  }

  private async requestJson<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const hasBody = body !== undefined;
    const res = await fetch(url, {
      method,
      headers: this.buildHeaders(hasBody),
      body: hasBody ? JSON.stringify(body) : undefined
    });

    const text = await res.text();
    if (!res.ok) {
      throw new HubApiError(
        res.status,
        `Hub API ${method} ${path} failed (${res.status}): ${text || res.statusText}`
      );
    }
    if (!text) {
      return {} as T;
    }
    return JSON.parse(text) as T;
  }

  private async requestText(method: string, path: string): Promise<string> {
    const url = `${this.baseUrl}${path}`;
    const res = await fetch(url, {
      method,
      headers: this.buildHeaders(false)
    });
    const text = await res.text();
    if (!res.ok) {
      throw new HubApiError(
        res.status,
        `Hub API ${method} ${path} failed (${res.status}): ${text || res.statusText}`
      );
    }
    return text;
  }

  async getState(): Promise<HubStateResponse> {
    return this.requestJson<HubStateResponse>('GET', '/api/state');
  }

  async setGovernance(input: {
    mode: GovernanceMode;
    maxSubtasksPerMission?: number;
    quarantineAfterFailures?: number;
    defaultLeaseTtlSec?: number;
  }): Promise<{ project: ProjectConfig }> {
    return this.requestJson<{ project: ProjectConfig }>('PATCH', '/api/project/governance', input);
  }

  async listDepartments(): Promise<{ departments: Department[] }> {
    return this.requestJson<{ departments: Department[] }>('GET', '/api/departments');
  }

  async createDepartment(input: CreateDepartmentInput): Promise<{ department: Department }> {
    return this.requestJson<{ department: Department }>('POST', '/api/departments', input);
  }

  async listWorkers(): Promise<{ workers: WorkerProfile[] }> {
    return this.requestJson<{ workers: WorkerProfile[] }>('GET', '/api/workers');
  }

  async readBrain(key: string): Promise<{ doc: BrainDoc }> {
    return this.requestJson<{ doc: BrainDoc }>('GET', `/api/brain/${encodeURIComponent(key)}`);
  }

  async writeBrain(key: string, content: string, updatedBy = 'cto'): Promise<{ doc: BrainDoc }> {
    return this.requestJson<{ doc: BrainDoc }>('PUT', `/api/brain/${encodeURIComponent(key)}`, {
      content,
      updatedBy
    });
  }

  async readBoard(params?: { room?: string; limit?: number }): Promise<{ messages: BoardMessage[] }> {
    const qs = new URLSearchParams();
    if (params?.room) qs.set('room', params.room);
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.requestJson<{ messages: BoardMessage[] }>('GET', `/api/board${suffix}`);
  }

  async postBoard(input: PostBoardInput): Promise<{ message: BoardMessage }> {
    return this.requestJson<{ message: BoardMessage }>('POST', '/api/board', input);
  }

  async listTasks(params?: {
    status?: TaskStatus;
    parentTaskId?: string;
    department?: string;
  }): Promise<{ tasks: TaskRecord[] }> {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.parentTaskId) qs.set('parentTaskId', params.parentTaskId);
    if (params?.department) qs.set('department', params.department);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.requestJson<{ tasks: TaskRecord[] }>('GET', `/api/tasks${suffix}`);
  }

  async getTask(taskId: string): Promise<{ task: TaskRecord; deliverable?: Deliverable }> {
    return this.requestJson<{ task: TaskRecord; deliverable?: Deliverable }>(
      'GET',
      `/api/tasks/${encodeURIComponent(taskId)}`
    );
  }

  async createTask(input: CreateTaskInput): Promise<{ task: TaskRecord }> {
    return this.requestJson<{ task: TaskRecord }>('POST', '/api/tasks', input);
  }

  async approveTask(
    taskId: string,
    approved: boolean,
    notes?: string
  ): Promise<{ task: TaskRecord; spawnedSubtasks?: TaskRecord[] }> {
    return this.requestJson<{ task: TaskRecord; spawnedSubtasks?: TaskRecord[] }>(
      'POST',
      `/api/tasks/${encodeURIComponent(taskId)}/approve`,
      { approved, notes }
    );
  }

  async verifyTask(
    taskId: string,
    passed: boolean,
    notes?: string
  ): Promise<{ task: TaskRecord; worker: WorkerProfile | null; quarantined: boolean }> {
    return this.requestJson<{ task: TaskRecord; worker: WorkerProfile | null; quarantined: boolean }>(
      'POST',
      `/api/tasks/${encodeURIComponent(taskId)}/verify`,
      { passed, notes }
    );
  }

  async getBlobText(ref: string): Promise<string> {
    return this.requestText('GET', `/api/blobs/${encodeURIComponent(ref)}`);
  }

  async getDeliverable(ref: string): Promise<Deliverable> {
    const raw = await this.getBlobText(ref);
    return JSON.parse(raw) as Deliverable;
  }

  async listPacks(): Promise<{ packs: WorkflowPackSummary[] }> {
    return this.requestJson<{ packs: WorkflowPackSummary[] }>('GET', '/api/packs');
  }

  async applyPack(packId: WorkflowPackId, overwrite?: boolean): Promise<ApplyPackResult> {
    return this.requestJson<ApplyPackResult>('POST', '/api/packs/apply', {
      packId,
      overwrite
    });
  }

  async listToolApprovals(status?: 'pending' | 'approved' | 'rejected'): Promise<{
    approvals: Array<NonNullable<HubToolInvokeResponse['approval']>>;
  }> {
    const suffix = status ? `?status=${encodeURIComponent(status)}` : '';
    return this.requestJson('GET', `/api/tools/approvals${suffix}`);
  }

  async invokeLocalTool(
    tool: string,
    args: Record<string, unknown> = {},
    reason?: string
  ): Promise<HubToolInvokeResponse> {
    return this.requestJson<HubToolInvokeResponse>('POST', '/api/tools/invoke', {
      tool,
      args,
      reason
    });
  }

  async resolveToolApproval(
    approvalId: string,
    approved: boolean,
    note?: string
  ): Promise<{
    approval: NonNullable<HubToolInvokeResponse['approval']>;
    item?: NeedsYouItemRecord;
  }> {
    return this.requestJson('POST', `/api/tools/approvals/${encodeURIComponent(approvalId)}/resolve`, {
      approved,
      note
    });
  }

  async enqueueNeed(input: EnqueueNeedInput): Promise<{ item: NeedsYouItemRecord }> {
    return this.requestJson<{ item: NeedsYouItemRecord }>('POST', '/api/onemind/needs-you', input);
  }

  async resolveNeed(
    needId: string,
    approved: boolean,
    note?: string
  ): Promise<{ item: NeedsYouItemRecord; seat?: OneMindSeat }> {
    return this.requestJson<{ item: NeedsYouItemRecord; seat?: OneMindSeat }>(
      'POST',
      `/api/onemind/needs-you/${encodeURIComponent(needId)}/resolve`,
      { approved, note }
    );
  }
}
