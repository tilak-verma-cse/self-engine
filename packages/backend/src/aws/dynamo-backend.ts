import { randomUUID } from 'node:crypto';
import type {
  BoardMessage,
  BrainDoc,
  Department,
  Deliverable,
  ProjectConfig,
  TaskRecord,
  TaskStatus,
  WorkerProfile
} from '@self-engine/protocol';
import {
  buildSubtasksFromPlan,
  canWorkerClaimTask,
  initialTaskStatus,
  validateDeliverable
} from '../governance.js';
import type {
  ApproveTaskResult,
  BackendStateSnapshot,
  CooldownResult,
  CreateDepartmentInput,
  CreateTaskInput,
  FailTaskResult,
  GovernanceUpdateInput,
  ListBoardMessagesFilter,
  ListTasksFilter,
  ListWorkersFilter,
  PostBoardMessageInput,
  ReapResult,
  RegisterWorkerInput,
  RelaySubmissionRecord,
  SubmitDeliverableResult,
  SwarmBackend,
  VerifyTaskResult
} from '../types.js';

export interface DynamoCommandLike {
  readonly commandName: string;
  readonly input: Record<string, unknown>;
}

export interface DynamoDocClientLike {
  send(command: DynamoCommandLike): Promise<unknown>;
}

export interface DynamoBackendOptions {
  client: DynamoDocClientLike;
  tableName: string;
  defaultProjectId?: string;
}

interface DynamoItem {
  PK: string;
  SK: string;
  entityType: string;
  data: Record<string, unknown>;
}

function cmd(commandName: string, input: Record<string, unknown>): DynamoCommandLike {
  return { commandName, input };
}

function nowIso(): string {
  return new Date().toISOString();
}

export class DynamoBackend implements SwarmBackend {
  readonly mode = 'dynamodb' as const;
  private readonly client: DynamoDocClientLike;
  private readonly tableName: string;
  private readonly defaultProjectId: string;

  constructor(opts: DynamoBackendOptions) {
    this.client = opts.client;
    this.tableName = opts.tableName;
    this.defaultProjectId = opts.defaultProjectId ?? 'default';
  }

  private pk(projectId?: string): string {
    return `PROJECT#${projectId ?? this.defaultProjectId}`;
  }

  private async putEntity(
    projectId: string,
    sk: string,
    entityType: string,
    data: unknown
  ): Promise<void> {
    await this.client.send(
      cmd('PutCommand', {
        TableName: this.tableName,
        Item: {
          PK: this.pk(projectId),
          SK: sk,
          entityType,
          data
        }
      })
    );
  }

  private async getEntity<T>(projectId: string, sk: string): Promise<T | null> {
    const res = (await this.client.send(
      cmd('GetCommand', {
        TableName: this.tableName,
        Key: { PK: this.pk(projectId), SK: sk }
      })
    )) as { Item?: DynamoItem } | undefined;
    return res?.Item ? (res.Item.data as T) : null;
  }

  private async queryByPrefix<T>(projectId: string, skPrefix: string): Promise<T[]> {
    const res = (await this.client.send(
      cmd('QueryCommand', {
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': this.pk(projectId),
          ':prefix': skPrefix
        }
      })
    )) as { Items?: DynamoItem[] } | undefined;
    return (res?.Items ?? []).map((item) => item.data as T);
  }

  private async getDepartmentByName(projectId: string, name: string): Promise<Department | null> {
    return this.getEntity<Department>(projectId, `DEPT#${name}`);
  }

  async ensureDefaultProject(name = 'Self Engine Project'): Promise<ProjectConfig> {
    const existing = await this.getEntity<ProjectConfig>(this.defaultProjectId, 'CONFIG');
    if (existing) return existing;
    const project: ProjectConfig = {
      id: this.defaultProjectId,
      name,
      governanceMode: 'supervised',
      maxSubtasksPerMission: 10,
      quarantineAfterFailures: 3,
      defaultLeaseTtlSec: 120,
      createdAt: nowIso()
    };
    await this.putEntity(this.defaultProjectId, 'CONFIG', 'Project', project);
    return project;
  }

  async getProject(projectId?: string): Promise<ProjectConfig> {
    const pid = projectId ?? this.defaultProjectId;
    const p = await this.getEntity<ProjectConfig>(pid, 'CONFIG');
    if (p) return p;
    return this.ensureDefaultProject();
  }

  async updateGovernance(input: GovernanceUpdateInput, projectId?: string): Promise<ProjectConfig> {
    const pid = projectId ?? this.defaultProjectId;
    const current = await this.getProject(pid);
    const updated: ProjectConfig = {
      ...current,
      governanceMode: input.mode,
      maxSubtasksPerMission: input.maxSubtasksPerMission ?? current.maxSubtasksPerMission,
      quarantineAfterFailures: input.quarantineAfterFailures ?? current.quarantineAfterFailures,
      defaultLeaseTtlSec: input.defaultLeaseTtlSec ?? current.defaultLeaseTtlSec
    };
    await this.putEntity(pid, 'CONFIG', 'Project', updated);
    return updated;
  }

  async listDepartments(projectId?: string): Promise<Department[]> {
    return this.queryByPrefix<Department>(projectId ?? this.defaultProjectId, 'DEPT#');
  }

  async createDepartment(input: CreateDepartmentInput, projectId?: string): Promise<Department> {
    const pid = projectId ?? this.defaultProjectId;
    const existing = await this.getDepartmentByName(pid, input.name);
    const dept: Department = {
      id: existing?.id ?? randomUUID(),
      projectId: pid,
      name: input.name,
      description: input.description ?? existing?.description ?? '',
      ownedPaths: input.ownedPaths ?? existing?.ownedPaths ?? [],
      managerWorkerId: input.managerWorkerId ?? existing?.managerWorkerId ?? null,
      createdAt: existing?.createdAt ?? nowIso()
    };
    await this.putEntity(pid, `DEPT#${input.name}`, 'Department', dept);
    return dept;
  }

  async listWorkers(filter?: ListWorkersFilter, projectId?: string): Promise<WorkerProfile[]> {
    let workers = await this.queryByPrefix<WorkerProfile>(
      projectId ?? this.defaultProjectId,
      'WORKER#'
    );
    if (filter?.department) workers = workers.filter((w) => w.department === filter.department);
    if (filter?.status) workers = workers.filter((w) => w.status === filter.status);
    if (filter?.role) workers = workers.filter((w) => w.roles.includes(filter.role!));
    return workers;
  }

  async getWorker(workerId: string): Promise<WorkerProfile | null> {
    return this.getEntity<WorkerProfile>(this.defaultProjectId, `WORKER#${workerId}`);
  }

  async registerWorker(input: RegisterWorkerInput, projectId?: string): Promise<WorkerProfile> {
    const pid = projectId ?? this.defaultProjectId;
    const now = nowIso();
    const worker: WorkerProfile = {
      id: randomUUID(),
      projectId: pid,
      name: input.name,
      deviceId: input.deviceId ?? 'local',
      ownerLabel: input.ownerLabel ?? 'local-user',
      ownerEmail: input.ownerEmail ?? null,
      avatarUrl: input.avatarUrl ?? null,
      department: input.department,
      roles: input.roles,
      tier: input.tier ?? 'standard',
      provider: input.provider,
      model: input.model ?? 'default',
      maxContextTokens: input.maxContextTokens ?? 128000,
      status: 'idle',
      activeTaskId: null,
      cooldownUntil: null,
      passCount: 0,
      failCount: 0,
      consecutiveFailures: 0,
      lastHeartbeatAt: now,
      createdAt: now
    };
    await this.putEntity(pid, `WORKER#${worker.id}`, 'Worker', worker);
    return worker;
  }

  async heartbeatWorker(workerId: string, activeTaskId?: string | null): Promise<WorkerProfile> {
    const worker = await this.getWorker(workerId);
    if (!worker) throw new Error(`Worker not found: ${workerId}`);
    const nextTaskId = activeTaskId !== undefined ? activeTaskId : worker.activeTaskId;
    const updated: WorkerProfile = {
      ...worker,
      lastHeartbeatAt: nowIso(),
      activeTaskId: nextTaskId,
      status:
        worker.status === 'quarantined' || worker.status === 'cooldown'
          ? worker.status
          : nextTaskId
            ? 'busy'
            : 'idle'
    };
    await this.putEntity(worker.projectId, `WORKER#${worker.id}`, 'Worker', updated);
    return updated;
  }

  async setWorkerOffline(workerId: string): Promise<WorkerProfile | null> {
    const worker = await this.getWorker(workerId);
    if (!worker) return null;
    const updated: WorkerProfile = { ...worker, status: 'offline', activeTaskId: null };
    await this.putEntity(worker.projectId, `WORKER#${worker.id}`, 'Worker', updated);
    return updated;
  }

  async cooldownWorker(
    workerId: string,
    retryAfterSec: number,
    reason: string,
    taskId?: string
  ): Promise<CooldownResult> {
    const worker = await this.getWorker(workerId);
    if (!worker) throw new Error(`Worker not found: ${workerId}`);
    const cooldownUntil = new Date(Date.now() + Math.max(1, retryAfterSec) * 1000).toISOString();
    const updatedWorker: WorkerProfile = {
      ...worker,
      status: 'cooldown',
      cooldownUntil,
      activeTaskId: null,
      lastHeartbeatAt: nowIso()
    };
    await this.putEntity(worker.projectId, `WORKER#${worker.id}`, 'Worker', updatedWorker);

    let releasedTask: TaskRecord | null = null;
    const tid = taskId ?? worker.activeTaskId ?? undefined;
    if (tid) {
      const task = await this.getTask(tid);
      if (task && task.assignedWorkerId === workerId && task.status === 'leased') {
        releasedTask = {
          ...task,
          status: 'queued',
          assignedWorkerId: null,
          leaseExpiresAt: null,
          updatedAt: nowIso()
        };
        await this.putEntity(task.projectId, `TASK#${task.id}`, 'Task', releasedTask);
      }
    }

    await this.postBoardMessage(
      {
        author: worker.name,
        kind: 'dispatch',
        body: `Cooldown for ${retryAfterSec}s: ${reason}`,
        taskId: tid ?? null
      },
      worker.projectId
    );

    return { worker: updatedWorker, releasedTask };
  }

  async sweepExpiredCooldowns(projectId?: string): Promise<WorkerProfile[]> {
    const pid = projectId ?? this.defaultProjectId;
    const workers = await this.listWorkers({ status: 'cooldown' }, pid);
    const now = Date.now();
    const recovered: WorkerProfile[] = [];
    for (const w of workers) {
      if (w.cooldownUntil && Date.parse(w.cooldownUntil) <= now) {
        const next: WorkerProfile = { ...w, status: 'idle', cooldownUntil: null };
        await this.putEntity(pid, `WORKER#${w.id}`, 'Worker', next);
        recovered.push(next);
      }
    }
    return recovered;
  }

  async unquarantineWorker(workerId: string): Promise<WorkerProfile> {
    const worker = await this.getWorker(workerId);
    if (!worker) throw new Error(`Worker not found: ${workerId}`);
    const updated: WorkerProfile = {
      ...worker,
      status: 'idle',
      consecutiveFailures: 0,
      cooldownUntil: null
    };
    await this.putEntity(worker.projectId, `WORKER#${worker.id}`, 'Worker', updated);
    return updated;
  }

  async listTasks(filter?: ListTasksFilter, projectId?: string): Promise<TaskRecord[]> {
    let tasks = await this.queryByPrefix<TaskRecord>(projectId ?? this.defaultProjectId, 'TASK#');
    if (filter?.status) tasks = tasks.filter((t) => t.status === filter.status);
    if (filter?.parentTaskId) tasks = tasks.filter((t) => t.parentTaskId === filter.parentTaskId);
    if (filter?.department) tasks = tasks.filter((t) => t.department === filter.department);
    return tasks;
  }

  async getTask(taskId: string): Promise<TaskRecord | null> {
    return this.getEntity<TaskRecord>(this.defaultProjectId, `TASK#${taskId}`);
  }

  async createTask(input: CreateTaskInput, projectId?: string): Promise<TaskRecord> {
    const pid = projectId ?? this.defaultProjectId;
    const project = await this.getProject(pid);
    const now = nowIso();
    const task: TaskRecord = {
      id: randomUUID(),
      projectId: pid,
      kind: input.kind ?? 'mission',
      parentTaskId: input.parentTaskId ?? null,
      title: input.title,
      department: input.department,
      target: input.target,
      minTier: input.minTier ?? 'standard',
      outputKind: input.outputKind,
      brief: input.brief,
      brainKeys: input.brainKeys ?? [],
      contextBundleRef: input.contextBundleRef ?? null,
      allowedPaths: input.allowedPaths ?? [],
      dependsOnTaskIds: input.dependsOnTaskIds ?? [],
      leaseTtlSec: input.leaseTtlSec ?? project.defaultLeaseTtlSec,
      maxRetries: input.maxRetries ?? 3,
      status: initialTaskStatus(project.governanceMode),
      assignedWorkerId: null,
      leaseExpiresAt: null,
      attemptCount: 0,
      deliverableRef: null,
      verificationNotes: null,
      createdBy: input.createdBy ?? 'cto',
      createdAt: now,
      updatedAt: now
    };
    await this.putEntity(pid, `TASK#${task.id}`, 'Task', task);
    return task;
  }

  async claimNextTask(projectId: string, workerId: string): Promise<TaskRecord | null> {
    const worker = await this.getWorker(workerId);
    if (!worker) return null;

    const project = await this.getProject(projectId);
    const allTasks = await this.listTasks(undefined, projectId);
    const taskById = new Map(allTasks.map((t) => [t.id, t]));
    const isDepVerified = (depId: string) => taskById.get(depId)?.status === 'verified';

    for (const candidate of allTasks) {
      if (!canWorkerClaimTask(worker, candidate, isDepVerified)) continue;

      const leaseExpiresAt = new Date(
        Date.now() + (candidate.leaseTtlSec || project.defaultLeaseTtlSec || 120) * 1000
      ).toISOString();
      const updatedAt = nowIso();
      const claimedTask: TaskRecord = {
        ...candidate,
        status: 'leased',
        assignedWorkerId: worker.id,
        leaseExpiresAt,
        attemptCount: candidate.attemptCount + 1,
        updatedAt
      };

      try {
        await this.client.send(
          cmd('UpdateCommand', {
            TableName: this.tableName,
            Key: { PK: this.pk(projectId), SK: `TASK#${candidate.id}` },
            UpdateExpression: 'SET #data = :newData',
            ConditionExpression: '#data.#status = :expectedStatus',
            ExpressionAttributeNames: { '#data': 'data', '#status': 'status' },
            ExpressionAttributeValues: {
              ':newData': claimedTask,
              ':expectedStatus': 'queued'
            }
          })
        );
      } catch (err) {
        if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
          continue;
        }
        throw err;
      }

      const busyWorker: WorkerProfile = {
        ...worker,
        status: 'busy',
        activeTaskId: claimedTask.id,
        lastHeartbeatAt: updatedAt
      };
      await this.putEntity(projectId, `WORKER#${worker.id}`, 'Worker', busyWorker);
      return claimedTask;
    }
    return null;
  }

  async reapExpiredLeases(projectId?: string): Promise<ReapResult[]> {
    const pid = projectId ?? this.defaultProjectId;
    const tasks = await this.listTasks({ status: 'leased' }, pid);
    const now = Date.now();
    const results: ReapResult[] = [];

    for (const task of tasks) {
      if (!task.leaseExpiresAt || Date.parse(task.leaseExpiresAt) > now) continue;
      const newStatus: TaskStatus = task.attemptCount >= task.maxRetries ? 'escalated' : 'queued';
      const updated: TaskRecord = {
        ...task,
        status: newStatus,
        assignedWorkerId: null,
        leaseExpiresAt: null,
        updatedAt: nowIso()
      };

      try {
        await this.client.send(
          cmd('UpdateCommand', {
            TableName: this.tableName,
            Key: { PK: this.pk(pid), SK: `TASK#${task.id}` },
            UpdateExpression: 'SET #data = :newData',
            ConditionExpression: '#data.#status = :expectedStatus',
            ExpressionAttributeNames: { '#data': 'data', '#status': 'status' },
            ExpressionAttributeValues: {
              ':newData': updated,
              ':expectedStatus': 'leased'
            }
          })
        );
      } catch (err) {
        if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') continue;
        throw err;
      }

      if (task.assignedWorkerId) {
        const w = await this.getWorker(task.assignedWorkerId);
        if (w && w.activeTaskId === task.id) {
          await this.putEntity(pid, `WORKER#${w.id}`, 'Worker', {
            ...w,
            status: 'idle',
            activeTaskId: null
          });
        }
      }

      let escalationMessage: BoardMessage | undefined;
      if (newStatus === 'escalated') {
        escalationMessage = await this.postBoardMessage(
          {
            author: 'governance',
            kind: 'escalation',
            body: `Task "${task.title}" escalated after lease expiry (${task.attemptCount}/${task.maxRetries} attempts).`,
            taskId: task.id
          },
          pid
        );
      }

      results.push({
        taskId: task.id,
        workerId: task.assignedWorkerId,
        newStatus,
        escalationMessage
      });
    }
    return results;
  }

  async approveTask(taskId: string, approved: boolean, notes?: string): Promise<ApproveTaskResult> {
    const task = await this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const spawnedSubtasks: TaskRecord[] = [];
    const boardMessages: BoardMessage[] = [];

    const nextStatus: TaskStatus = approved ? 'queued' : 'cancelled';
    const updated: TaskRecord = {
      ...task,
      status: nextStatus,
      verificationNotes: notes ?? task.verificationNotes,
      updatedAt: nowIso()
    };
    await this.putEntity(task.projectId, `TASK#${task.id}`, 'Task', updated);

    if (approved) {
      const pendingChildren = await this.listTasks(
        { parentTaskId: task.id, status: 'pending_approval' },
        task.projectId
      );
      for (const child of pendingChildren) {
        const queuedChild: TaskRecord = { ...child, status: 'queued', updatedAt: nowIso() };
        await this.putEntity(task.projectId, `TASK#${child.id}`, 'Task', queuedChild);
        spawnedSubtasks.push(queuedChild);
      }
    }

    boardMessages.push(
      await this.postBoardMessage(
        {
          author: 'ceo',
          kind: 'approval',
          body: `${approved ? 'Approved' : 'Rejected'} task "${task.title}"${notes ? `: ${notes}` : ''}`,
          taskId: task.id
        },
        task.projectId
      )
    );

    return { task: updated, spawnedSubtasks, boardMessages };
  }

  async submitDeliverable(
    taskId: string,
    workerId: string,
    deliverable: Deliverable,
    deliverableRef?: string
  ): Promise<SubmitDeliverableResult> {
    const task = await this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const worker = await this.getWorker(workerId);
    if (!worker) throw new Error(`Worker not found: ${workerId}`);
    const project = await this.getProject(task.projectId);
    const dept = await this.getDepartmentByName(task.projectId, task.department);
    const boardMessages: BoardMessage[] = [];
    const spawnedSubtasks: TaskRecord[] = [];

    const validation = validateDeliverable(task, deliverable, dept, project);
    if (!validation.ok) {
      const nextFailures = worker.consecutiveFailures + 1;
      const quarantined =
        validation.immediateQuarantine || nextFailures >= project.quarantineAfterFailures;
      const updatedWorker: WorkerProfile = {
        ...worker,
        failCount: worker.failCount + 1,
        consecutiveFailures: nextFailures,
        status: quarantined ? 'quarantined' : 'idle',
        activeTaskId: null
      };
      await this.putEntity(worker.projectId, `WORKER#${worker.id}`, 'Worker', updatedWorker);

      const updatedTask: TaskRecord = {
        ...task,
        status: 'escalated',
        assignedWorkerId: null,
        leaseExpiresAt: null,
        verificationNotes: validation.reason,
        updatedAt: nowIso()
      };
      await this.putEntity(task.projectId, `TASK#${task.id}`, 'Task', updatedTask);

      boardMessages.push(
        await this.postBoardMessage(
          {
            author: 'governance',
            kind: 'escalation',
            body: `Deliverable rejected for "${task.title}": ${validation.reason}`,
            taskId: task.id
          },
          task.projectId
        )
      );

      return {
        task: updatedTask,
        worker: updatedWorker,
        quarantined,
        spawnedSubtasks,
        escalated: true,
        boardMessages
      };
    }

    const updatedWorker: WorkerProfile = {
      ...worker,
      passCount: worker.passCount + 1,
      consecutiveFailures: 0,
      status: 'idle',
      activeTaskId: null,
      lastHeartbeatAt: nowIso()
    };
    await this.putEntity(worker.projectId, `WORKER#${worker.id}`, 'Worker', updatedWorker);

    const nextStatus: TaskStatus =
      project.governanceMode === 'autonomous' ? 'verified' : 'submitted';
    const updatedTask: TaskRecord = {
      ...task,
      status: nextStatus,
      deliverableRef: deliverableRef ?? null,
      leaseExpiresAt: null,
      updatedAt: nowIso()
    };
    await this.putEntity(task.projectId, `TASK#${task.id}`, 'Task', updatedTask);

    if (deliverable.plan) {
      const built = buildSubtasksFromPlan(
        deliverable.plan,
        task,
        project,
        worker.name,
        randomUUID,
        nowIso()
      );
      for (const sub of built) {
        await this.putEntity(task.projectId, `TASK#${sub.id}`, 'Task', sub);
        spawnedSubtasks.push(sub);
      }
    }

    boardMessages.push(
      await this.postBoardMessage(
        {
          author: worker.name,
          kind: 'deliverable',
          body: deliverable.summary,
          taskId: task.id,
          deliverableRef: deliverableRef ?? null
        },
        task.projectId
      )
    );

    return {
      task: updatedTask,
      worker: updatedWorker,
      quarantined: false,
      spawnedSubtasks,
      escalated: false,
      boardMessages
    };
  }

  async failTask(taskId: string, workerId: string, reason: string): Promise<FailTaskResult> {
    const task = await this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const worker = await this.getWorker(workerId);
    if (!worker) throw new Error(`Worker not found: ${workerId}`);
    const project = await this.getProject(task.projectId);

    const failures = worker.consecutiveFailures + 1;
    const quarantined = failures >= project.quarantineAfterFailures;
    const updatedWorker: WorkerProfile = {
      ...worker,
      failCount: worker.failCount + 1,
      consecutiveFailures: failures,
      status: quarantined ? 'quarantined' : 'idle',
      activeTaskId: null
    };
    await this.putEntity(worker.projectId, `WORKER#${worker.id}`, 'Worker', updatedWorker);

    const escalated = task.attemptCount >= task.maxRetries;
    const updatedTask: TaskRecord = {
      ...task,
      status: escalated ? 'escalated' : 'queued',
      assignedWorkerId: null,
      leaseExpiresAt: null,
      verificationNotes: reason,
      updatedAt: nowIso()
    };
    await this.putEntity(task.projectId, `TASK#${task.id}`, 'Task', updatedTask);

    const msg = await this.postBoardMessage(
      {
        author: 'governance',
        kind: escalated ? 'escalation' : 'verification',
        body: `Task "${task.title}" failed by ${worker.name}: ${reason}`,
        taskId: task.id
      },
      task.projectId
    );

    return { task: updatedTask, worker: updatedWorker, quarantined, escalated, boardMessages: [msg] };
  }

  async verifyTask(taskId: string, passed: boolean, notes?: string): Promise<VerifyTaskResult> {
    const task = await this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const project = await this.getProject(task.projectId);
    const worker = task.assignedWorkerId ? await this.getWorker(task.assignedWorkerId) : null;
    let updatedWorker = worker;
    let quarantined = false;

    if (worker && !passed) {
      const failures = worker.consecutiveFailures + 1;
      quarantined = failures >= project.quarantineAfterFailures;
      updatedWorker = {
        ...worker,
        failCount: worker.failCount + 1,
        consecutiveFailures: failures,
        status: quarantined ? 'quarantined' : 'idle'
      };
      await this.putEntity(worker.projectId, `WORKER#${worker.id}`, 'Worker', updatedWorker);
    }

    const updatedTask: TaskRecord = {
      ...task,
      status: passed ? 'verified' : task.attemptCount >= task.maxRetries ? 'escalated' : 'queued',
      assignedWorkerId: passed ? task.assignedWorkerId : null,
      leaseExpiresAt: null,
      verificationNotes: notes ?? task.verificationNotes,
      updatedAt: nowIso()
    };
    await this.putEntity(task.projectId, `TASK#${task.id}`, 'Task', updatedTask);

    const msg = await this.postBoardMessage(
      {
        author: 'cto',
        kind: 'verification',
        body: `Task "${task.title}" ${passed ? 'verified' : 'rejected'}${notes ? `: ${notes}` : ''}`,
        taskId: task.id
      },
      task.projectId
    );

    return {
      task: updatedTask,
      worker: updatedWorker,
      quarantined,
      promotedSubtasks: [],
      boardMessages: [msg]
    };
  }

  async listBrainDocs(projectId?: string): Promise<BrainDoc[]> {
    return this.queryByPrefix<BrainDoc>(projectId ?? this.defaultProjectId, 'BRAIN#');
  }

  async getBrainDoc(key: string, projectId?: string): Promise<BrainDoc | null> {
    return this.getEntity<BrainDoc>(projectId ?? this.defaultProjectId, `BRAIN#${key}`);
  }

  async putBrainDoc(
    key: string,
    content: string,
    updatedBy = 'ceo',
    projectId?: string
  ): Promise<BrainDoc> {
    const pid = projectId ?? this.defaultProjectId;
    const existing = await this.getBrainDoc(key, pid);
    const doc: BrainDoc = {
      projectId: pid,
      key,
      content,
      version: (existing?.version ?? 0) + 1,
      updatedBy,
      updatedAt: nowIso()
    };
    await this.putEntity(pid, `BRAIN#${key}`, 'BrainDoc', doc);
    return doc;
  }

  async listBoardMessages(
    filter?: ListBoardMessagesFilter,
    projectId?: string
  ): Promise<BoardMessage[]> {
    let msgs = await this.queryByPrefix<BoardMessage>(projectId ?? this.defaultProjectId, 'MSG#');
    if (filter?.room) msgs = msgs.filter((m) => m.room === filter.room);
    if (filter?.limit && filter.limit > 0) msgs = msgs.slice(-filter.limit);
    return msgs;
  }

  async postBoardMessage(input: PostBoardMessageInput, projectId?: string): Promise<BoardMessage> {
    const pid = projectId ?? this.defaultProjectId;
    const createdAt = nowIso();
    const mentions = Array.from(input.body.matchAll(/@([a-zA-Z0-9_-]+)/g)).map((m) => m[1]);
    const msg: BoardMessage = {
      id: randomUUID(),
      projectId: pid,
      room: input.room ?? 'general',
      author: input.author,
      kind: input.kind ?? 'chat',
      mentions,
      body: input.body,
      taskId: input.taskId ?? null,
      deliverableRef: input.deliverableRef ?? null,
      createdAt
    };
    await this.putEntity(pid, `MSG#${createdAt}#${msg.id}`, 'BoardMessage', msg);
    return msg;
  }

  async saveRelayResponse(
    taskId: string,
    workerId: string,
    rawText: string,
    projectId?: string
  ): Promise<RelaySubmissionRecord> {
    const pid = projectId ?? this.defaultProjectId;
    const rec: RelaySubmissionRecord = {
      id: randomUUID(),
      projectId: pid,
      taskId,
      workerId,
      rawText,
      createdAt: nowIso()
    };
    await this.putEntity(pid, `RELAY#${taskId}`, 'RelaySubmission', rec);
    return rec;
  }

  async getRelayResponse(taskId: string): Promise<RelaySubmissionRecord | null> {
    return this.getEntity<RelaySubmissionRecord>(this.defaultProjectId, `RELAY#${taskId}`);
  }

  async getStateSnapshot(projectId?: string): Promise<BackendStateSnapshot> {
    const pid = projectId ?? this.defaultProjectId;
    const [project, departments, workers, tasks, messages, brainDocs] = await Promise.all([
      this.getProject(pid),
      this.listDepartments(pid),
      this.listWorkers(undefined, pid),
      this.listTasks(undefined, pid),
      this.listBoardMessages(undefined, pid),
      this.listBrainDocs(pid)
    ]);
    return {
      project,
      departments,
      workers,
      tasks,
      messages,
      brainKeys: brainDocs.map((d) => d.key).sort()
    };
  }
}
