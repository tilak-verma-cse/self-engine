import type {
  BoardMessage,
  BoardMessageKind,
  BrainDoc,
  CapabilityTier,
  Deliverable,
  Department,
  GovernanceMode,
  OutputKind,
  ProjectConfig,
  TaskKind,
  TaskRecord,
  TaskStatus,
  WorkerProfile,
  WorkerRole,
  WorkerStatus
} from '@self-engine/protocol';

export interface GovernanceUpdateInput {
  mode: GovernanceMode;
  maxSubtasksPerMission?: number;
  quarantineAfterFailures?: number;
  defaultLeaseTtlSec?: number;
}

export interface CreateDepartmentInput {
  name: string;
  description?: string;
  ownedPaths?: string[];
  managerWorkerId?: string | null;
}

export interface RegisterWorkerInput {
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

export interface ListWorkersFilter {
  department?: string;
  status?: WorkerStatus;
  role?: WorkerRole;
}

export interface CreateTaskInput {
  kind?: TaskKind;
  parentTaskId?: string | null;
  title: string;
  department: string;
  target: string;
  minTier?: CapabilityTier;
  outputKind: OutputKind;
  brief: string;
  brainKeys?: string[];
  contextBundleRef?: string | null;
  allowedPaths?: string[];
  dependsOnTaskIds?: string[];
  leaseTtlSec?: number;
  maxRetries?: number;
  createdBy?: string;
}

export interface ListTasksFilter {
  status?: TaskStatus;
  parentTaskId?: string;
  department?: string;
}

export interface ListBoardMessagesFilter {
  room?: string;
  limit?: number;
}

export interface PostBoardMessageInput {
  room?: string;
  author: string;
  kind?: BoardMessageKind;
  body: string;
  taskId?: string | null;
  deliverableRef?: string | null;
}

export interface ReapResult {
  taskId: string;
  workerId: string | null;
  newStatus: TaskStatus;
  escalationMessage?: BoardMessage;
}

export interface CooldownResult {
  worker: WorkerProfile;
  releasedTask: TaskRecord | null;
}

export interface ApproveTaskResult {
  task: TaskRecord;
  spawnedSubtasks: TaskRecord[];
  boardMessages: BoardMessage[];
}

export interface SubmitDeliverableResult {
  task: TaskRecord;
  worker: WorkerProfile;
  quarantined: boolean;
  spawnedSubtasks: TaskRecord[];
  escalated: boolean;
  boardMessages: BoardMessage[];
}

export interface FailTaskResult {
  task: TaskRecord;
  worker: WorkerProfile;
  quarantined: boolean;
  escalated: boolean;
  boardMessages: BoardMessage[];
}

export interface VerifyTaskResult {
  task: TaskRecord;
  worker: WorkerProfile | null;
  quarantined: boolean;
  promotedSubtasks: TaskRecord[];
  boardMessages: BoardMessage[];
}

export interface RelaySubmissionRecord {
  id: string;
  projectId: string;
  taskId: string;
  workerId: string;
  rawText: string;
  createdAt: string;
}

export interface BackendStateSnapshot {
  project: ProjectConfig;
  departments: Department[];
  workers: WorkerProfile[];
  tasks: TaskRecord[];
  messages: BoardMessage[];
  brainKeys: string[];
}

export interface SwarmBackend {
  readonly mode: 'local' | 'supabase' | 'dynamodb';
  close?(): Promise<void> | void;

  ensureDefaultProject(name?: string): Promise<ProjectConfig>;
  getProject(projectId?: string): Promise<ProjectConfig>;
  updateGovernance(input: GovernanceUpdateInput, projectId?: string): Promise<ProjectConfig>;

  listDepartments(projectId?: string): Promise<Department[]>;
  createDepartment(input: CreateDepartmentInput, projectId?: string): Promise<Department>;

  listWorkers(filter?: ListWorkersFilter, projectId?: string): Promise<WorkerProfile[]>;
  getWorker(workerId: string): Promise<WorkerProfile | null>;
  registerWorker(input: RegisterWorkerInput, projectId?: string): Promise<WorkerProfile>;
  heartbeatWorker(workerId: string, activeTaskId?: string | null): Promise<WorkerProfile>;
  setWorkerOffline(workerId: string): Promise<WorkerProfile | null>;
  cooldownWorker(
    workerId: string,
    retryAfterSec: number,
    reason: string,
    taskId?: string
  ): Promise<CooldownResult>;
  sweepExpiredCooldowns(projectId?: string): Promise<WorkerProfile[]>;
  unquarantineWorker(workerId: string): Promise<WorkerProfile>;

  listTasks(filter?: ListTasksFilter, projectId?: string): Promise<TaskRecord[]>;
  getTask(taskId: string): Promise<TaskRecord | null>;
  createTask(input: CreateTaskInput, projectId?: string): Promise<TaskRecord>;
  claimNextTask(projectId: string, workerId: string): Promise<TaskRecord | null>;
  reapExpiredLeases(projectId?: string): Promise<ReapResult[]>;

  approveTask(taskId: string, approved: boolean, notes?: string): Promise<ApproveTaskResult>;
  submitDeliverable(
    taskId: string,
    workerId: string,
    deliverable: Deliverable,
    deliverableRef?: string
  ): Promise<SubmitDeliverableResult>;
  failTask(taskId: string, workerId: string, reason: string): Promise<FailTaskResult>;
  verifyTask(taskId: string, passed: boolean, notes?: string): Promise<VerifyTaskResult>;

  listBrainDocs(projectId?: string): Promise<BrainDoc[]>;
  getBrainDoc(key: string, projectId?: string): Promise<BrainDoc | null>;
  putBrainDoc(key: string, content: string, updatedBy?: string, projectId?: string): Promise<BrainDoc>;

  listBoardMessages(filter?: ListBoardMessagesFilter, projectId?: string): Promise<BoardMessage[]>;
  postBoardMessage(input: PostBoardMessageInput, projectId?: string): Promise<BoardMessage>;

  saveRelayResponse(
    taskId: string,
    workerId: string,
    rawText: string,
    projectId?: string
  ): Promise<RelaySubmissionRecord>;
  getRelayResponse(taskId: string): Promise<RelaySubmissionRecord | null>;

  getStateSnapshot(projectId?: string): Promise<BackendStateSnapshot>;
}
