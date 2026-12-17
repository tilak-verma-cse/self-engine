import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  parseMentions,
  type BoardMessage,
  type BrainDoc,
  type Deliverable,
  type Department,
  type ProjectConfig,
  type TaskRecord,
  type TaskStatus,
  type WorkerProfile
} from '@self-engine/protocol';
import {
  buildSubtasksFromPlan,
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

interface DbRow {
  [key: string]: unknown;
}

export class SupabaseBackend implements SwarmBackend {
  readonly mode = 'supabase' as const;
  private readonly client: SupabaseClient;
  private cachedProjectId: string | null = null;

  constructor(client: SupabaseClient, defaultProjectId?: string) {
    this.client = client;
    this.cachedProjectId = defaultProjectId ?? null;
  }

  private mapProject(row: DbRow): ProjectConfig {
    return {
      id: String(row.id),
      name: String(row.name),
      governanceMode: String(row.governance_mode) as ProjectConfig['governanceMode'],
      maxSubtasksPerMission: Number(row.max_subtasks_per_mission),
      quarantineAfterFailures: Number(row.quarantine_after_failures),
      defaultLeaseTtlSec: Number(row.default_lease_ttl_sec),
      createdAt: String(row.created_at)
    };
  }

  private mapDepartment(row: DbRow): Department {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      name: String(row.name),
      description: String(row.description ?? ''),
      ownedPaths: Array.isArray(row.owned_paths) ? (row.owned_paths as string[]) : [],
      managerWorkerId: row.manager_worker_id ? String(row.manager_worker_id) : null,
      createdAt: String(row.created_at)
    };
  }

  private mapWorker(row: DbRow): WorkerProfile {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      name: String(row.name),
      deviceId: String(row.device_id ?? 'local'),
      ownerLabel: String(row.owner_label ?? 'local-user'),
      ownerEmail: row.owner_email ? String(row.owner_email) : null,
      avatarUrl: row.avatar_url ? String(row.avatar_url) : null,
      department: String(row.department),
      roles: Array.isArray(row.roles) ? (row.roles as WorkerProfile['roles']) : ['engineer'],
      tier: String(row.tier) as WorkerProfile['tier'],
      provider: String(row.provider),
      model: String(row.model ?? 'default'),
      maxContextTokens: Number(row.max_context_tokens ?? 128000),
      status: String(row.status) as WorkerProfile['status'],
      activeTaskId: row.active_task_id ? String(row.active_task_id) : null,
      cooldownUntil: row.cooldown_until ? String(row.cooldown_until) : null,
      passCount: Number(row.pass_count ?? 0),
      failCount: Number(row.fail_count ?? 0),
      consecutiveFailures: Number(row.consecutive_failures ?? 0),
      lastHeartbeatAt: String(row.last_heartbeat_at),
      createdAt: String(row.created_at)
    };
  }

  private mapTask(row: DbRow): TaskRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      kind: String(row.kind) as TaskRecord['kind'],
      parentTaskId: row.parent_task_id ? String(row.parent_task_id) : null,
      title: String(row.title),
      department: String(row.department),
      target: String(row.target),
      minTier: String(row.min_tier) as TaskRecord['minTier'],
      outputKind: String(row.output_kind) as TaskRecord['outputKind'],
      brief: String(row.brief),
      brainKeys: Array.isArray(row.brain_keys) ? (row.brain_keys as string[]) : [],
      contextBundleRef: row.context_bundle_ref ? String(row.context_bundle_ref) : null,
      allowedPaths: Array.isArray(row.allowed_paths) ? (row.allowed_paths as string[]) : [],
      dependsOnTaskIds: Array.isArray(row.depends_on_task_ids)
        ? (row.depends_on_task_ids as string[])
        : [],
      leaseTtlSec: Number(row.lease_ttl_sec ?? 120),
      maxRetries: Number(row.max_retries ?? 3),
      status: String(row.status) as TaskStatus,
      assignedWorkerId: row.assigned_worker_id ? String(row.assigned_worker_id) : null,
      leaseExpiresAt: row.lease_expires_at ? String(row.lease_expires_at) : null,
      attemptCount: Number(row.attempt_count ?? 0),
      deliverableRef: row.deliverable_ref ? String(row.deliverable_ref) : null,
      verificationNotes: row.verification_notes ? String(row.verification_notes) : null,
      createdBy: String(row.created_by ?? 'cto'),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }

  private mapBrainDoc(row: DbRow): BrainDoc {
    return {
      projectId: String(row.project_id),
      key: String(row.key),
      content: String(row.content ?? ''),
      version: Number(row.version ?? 1),
      updatedBy: String(row.updated_by ?? 'cto'),
      updatedAt: String(row.updated_at)
    };
  }

  private mapBoardMessage(row: DbRow): BoardMessage {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      room: String(row.room ?? 'general'),
      author: String(row.author),
      kind: String(row.kind ?? 'chat') as BoardMessage['kind'],
      mentions: Array.isArray(row.mentions) ? (row.mentions as string[]) : [],
      body: String(row.body),
      taskId: row.task_id ? String(row.task_id) : null,
      deliverableRef: row.deliverable_ref ? String(row.deliverable_ref) : null,
      createdAt: String(row.created_at)
    };
  }

  private async getCurrentUserId(): Promise<string | null> {
    try {
      const { data } = await this.client.auth.getUser();
      return data?.user?.id ?? null;
    } catch {
      return null;
    }
  }

  private async resolveProjectId(projectId?: string): Promise<string> {
    if (projectId) return projectId;
    if (this.cachedProjectId) return this.cachedProjectId;
    const proj = await this.ensureDefaultProject();
    this.cachedProjectId = proj.id;
    return proj.id;
  }

  async ensureDefaultProject(name = 'Self Engine Project'): Promise<ProjectConfig> {
    const { data: existing, error: selErr } = await this.client
      .from('projects')
      .select('*')
      .order('created_at', { ascending: true })
      .limit(1);
    if (selErr) throw new Error(`Supabase ensureDefaultProject failed: ${selErr.message}`);
    if (existing && existing.length > 0) {
      const mapped = this.mapProject(existing[0] as DbRow);
      this.cachedProjectId = mapped.id;
      return mapped;
    }

    const userId = await this.getCurrentUserId();
    const id = this.cachedProjectId ?? 'default';
    const nowIso = new Date().toISOString();
    const payload: Record<string, unknown> = {
      id,
      name,
      governance_mode: 'supervised',
      max_subtasks_per_mission: 10,
      quarantine_after_failures: 3,
      default_lease_ttl_sec: 120,
      created_at: nowIso
    };
    if (userId) {
      payload.created_by = userId;
    }

    const { data: inserted, error: insErr } = await this.client
      .from('projects')
      .insert(payload)
      .select('*')
      .single();
    if (insErr) throw new Error(`Supabase create default project failed: ${insErr.message}`);
    const mapped = this.mapProject(inserted as DbRow);
    this.cachedProjectId = mapped.id;
    return mapped;
  }

  async getProject(projectId?: string): Promise<ProjectConfig> {
    const pid = await this.resolveProjectId(projectId);
    const { data, error } = await this.client
      .from('projects')
      .select('*')
      .eq('id', pid)
      .single();
    if (error || !data) throw new Error(`Project not found: ${error?.message ?? pid}`);
    return this.mapProject(data as DbRow);
  }

  async updateGovernance(input: GovernanceUpdateInput, projectId?: string): Promise<ProjectConfig> {
    const pid = await this.resolveProjectId(projectId);
    const patch: Record<string, unknown> = { governance_mode: input.mode };
    if (input.maxSubtasksPerMission !== undefined) {
      patch.max_subtasks_per_mission = input.maxSubtasksPerMission;
    }
    if (input.quarantineAfterFailures !== undefined) {
      patch.quarantine_after_failures = input.quarantineAfterFailures;
    }
    if (input.defaultLeaseTtlSec !== undefined) {
      patch.default_lease_ttl_sec = input.defaultLeaseTtlSec;
    }
    const { data, error } = await this.client
      .from('projects')
      .update(patch)
      .eq('id', pid)
      .select('*')
      .single();
    if (error || !data) throw new Error(`updateGovernance failed: ${error?.message ?? pid}`);
    return this.mapProject(data as DbRow);
  }

  async listDepartments(projectId?: string): Promise<Department[]> {
    const pid = await this.resolveProjectId(projectId);
    const { data, error } = await this.client
      .from('departments')
      .select('*')
      .eq('project_id', pid)
      .order('created_at', { ascending: true });
    if (error) throw new Error(`listDepartments failed: ${error.message}`);
    return (data ?? []).map((r) => this.mapDepartment(r as DbRow));
  }

  async createDepartment(input: CreateDepartmentInput, projectId?: string): Promise<Department> {
    const pid = await this.resolveProjectId(projectId);
    const { data: existing } = await this.client
      .from('departments')
      .select('*')
      .eq('project_id', pid)
      .eq('name', input.name)
      .maybeSingle();

    if (existing) {
      const existingDept = this.mapDepartment(existing as DbRow);
      const { data: updated, error } = await this.client
        .from('departments')
        .update({
          description: input.description ?? existingDept.description,
          owned_paths: input.ownedPaths ?? existingDept.ownedPaths,
          manager_worker_id:
            input.managerWorkerId !== undefined
              ? input.managerWorkerId
              : existingDept.managerWorkerId
        })
        .eq('id', existingDept.id)
        .select('*')
        .single();
      if (error || !updated) throw new Error(`createDepartment update failed: ${error?.message}`);
      return this.mapDepartment(updated as DbRow);
    }

    const nowIso = new Date().toISOString();
    const { data, error } = await this.client
      .from('departments')
      .insert({
        id: randomUUID(),
        project_id: pid,
        name: input.name,
        description: input.description ?? '',
        owned_paths: input.ownedPaths ?? [],
        manager_worker_id: input.managerWorkerId ?? null,
        created_at: nowIso
      })
      .select('*')
      .single();
    if (error || !data) throw new Error(`createDepartment failed: ${error?.message}`);
    return this.mapDepartment(data as DbRow);
  }

  async listWorkers(filter?: ListWorkersFilter, projectId?: string): Promise<WorkerProfile[]> {
    const pid = await this.resolveProjectId(projectId);
    let q = this.client
      .from('workers')
      .select('*')
      .eq('project_id', pid)
      .order('created_at', { ascending: true });
    if (filter?.department) q = q.eq('department', filter.department);
    if (filter?.status) q = q.eq('status', filter.status);
    const { data, error } = await q;
    if (error) throw new Error(`listWorkers failed: ${error.message}`);
    let workers = (data ?? []).map((r) => this.mapWorker(r as DbRow));
    if (filter?.role) {
      workers = workers.filter((w) => w.roles.includes(filter.role!));
    }
    return workers;
  }

  async getWorker(workerId: string): Promise<WorkerProfile | null> {
    const { data, error } = await this.client
      .from('workers')
      .select('*')
      .eq('id', workerId)
      .maybeSingle();
    if (error) throw new Error(`getWorker failed: ${error.message}`);
    return data ? this.mapWorker(data as DbRow) : null;
  }

  async registerWorker(input: RegisterWorkerInput, projectId?: string): Promise<WorkerProfile> {
    const pid = await this.resolveProjectId(projectId);
    const nowIso = new Date().toISOString();
    const userId = await this.getCurrentUserId();

    const { data: existingData } = await this.client
      .from('workers')
      .select('*')
      .eq('project_id', pid)
      .eq('name', input.name)
      .maybeSingle();

    if (existingData) {
      const existing = this.mapWorker(existingData as DbRow);
      let nextStatus: WorkerProfile['status'] = 'idle';
      let nextCooldownUntil: string | null = null;
      if (existing.status === 'quarantined') {
        nextStatus = 'quarantined';
        nextCooldownUntil = existing.cooldownUntil;
      } else if (
        existing.status === 'cooldown' &&
        existing.cooldownUntil &&
        existing.cooldownUntil > nowIso
      ) {
        nextStatus = 'cooldown';
        nextCooldownUntil = existing.cooldownUntil;
      }

      const { data: updated, error } = await this.client
        .from('workers')
        .update({
          user_id: userId ?? undefined,
          device_id: input.deviceId ?? existing.deviceId,
          owner_label: input.ownerLabel ?? existing.ownerLabel,
          owner_email: input.ownerEmail !== undefined ? input.ownerEmail : existing.ownerEmail,
          avatar_url: input.avatarUrl !== undefined ? input.avatarUrl : existing.avatarUrl,
          department: input.department,
          roles: input.roles,
          tier: input.tier ?? existing.tier,
          provider: input.provider,
          model: input.model ?? existing.model,
          max_context_tokens: input.maxContextTokens ?? existing.maxContextTokens,
          status: nextStatus,
          active_task_id: null,
          cooldown_until: nextCooldownUntil,
          last_heartbeat_at: nowIso
        })
        .eq('id', existing.id)
        .select('*')
        .single();
      if (error || !updated) throw new Error(`registerWorker update failed: ${error?.message}`);
      return this.mapWorker(updated as DbRow);
    }

    const { data: created, error } = await this.client
      .from('workers')
      .insert({
        id: randomUUID(),
        project_id: pid,
        user_id: userId,
        name: input.name,
        device_id: input.deviceId ?? 'local',
        owner_label: input.ownerLabel ?? 'local-user',
        owner_email: input.ownerEmail ?? null,
        avatar_url: input.avatarUrl ?? null,
        department: input.department,
        roles: input.roles,
        tier: input.tier ?? 'standard',
        provider: input.provider,
        model: input.model ?? 'default',
        max_context_tokens: input.maxContextTokens ?? 128000,
        status: 'idle',
        active_task_id: null,
        cooldown_until: null,
        pass_count: 0,
        fail_count: 0,
        consecutive_failures: 0,
        last_heartbeat_at: nowIso,
        created_at: nowIso
      })
      .select('*')
      .single();
    if (error || !created) throw new Error(`registerWorker insert failed: ${error?.message}`);
    return this.mapWorker(created as DbRow);
  }

  async heartbeatWorker(
    workerId: string,
    activeTaskId?: string | null
  ): Promise<WorkerProfile> {
    const nowIso = new Date().toISOString();
    const patch: Record<string, unknown> = { last_heartbeat_at: nowIso };
    if (activeTaskId !== undefined) patch.active_task_id = activeTaskId;
    const { data, error } = await this.client
      .from('workers')
      .update(patch)
      .eq('id', workerId)
      .select('*')
      .single();
    if (error || !data) throw new Error(`heartbeatWorker failed: ${error?.message}`);
    return this.mapWorker(data as DbRow);
  }

  async setWorkerOffline(workerId: string): Promise<WorkerProfile | null> {
    const existing = await this.getWorker(workerId);
    if (!existing) return null;
    if (existing.status === 'quarantined') return existing;
    const nowIso = new Date().toISOString();
    const { data, error } = await this.client
      .from('workers')
      .update({ status: 'offline', last_heartbeat_at: nowIso })
      .eq('id', workerId)
      .select('*')
      .single();
    if (error || !data) return null;
    return this.mapWorker(data as DbRow);
  }

  async cooldownWorker(
    workerId: string,
    retryAfterSec: number,
    _reason: string,
    taskId?: string
  ): Promise<CooldownResult> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const cooldownUntil = new Date(nowMs + retryAfterSec * 1000).toISOString();

    const worker = await this.getWorker(workerId);
    if (!worker) throw new Error(`Worker not found: ${workerId}`);

    const nextStatus: WorkerProfile['status'] =
      worker.status === 'quarantined' ? 'quarantined' : 'cooldown';
    const { data: updatedW, error: wErr } = await this.client
      .from('workers')
      .update({
        status: nextStatus,
        cooldown_until: cooldownUntil,
        active_task_id: null,
        last_heartbeat_at: nowIso
      })
      .eq('id', workerId)
      .select('*')
      .single();
    if (wErr || !updatedW) throw new Error(`cooldownWorker failed: ${wErr?.message}`);

    const targetTaskId = taskId ?? worker.activeTaskId;
    let releasedTask: TaskRecord | null = null;
    if (targetTaskId) {
      const t = await this.getTask(targetTaskId);
      if (t && t.status === 'leased' && (!t.assignedWorkerId || t.assignedWorkerId === workerId)) {
        const nextAttempt = Math.max(0, t.attemptCount - 1);
        const { data: updatedT, error: tErr } = await this.client
          .from('tasks')
          .update({
            status: 'queued',
            assigned_worker_id: null,
            lease_expires_at: null,
            attempt_count: nextAttempt,
            updated_at: nowIso
          })
          .eq('id', t.id)
          .select('*')
          .single();
        if (!tErr && updatedT) {
          releasedTask = this.mapTask(updatedT as DbRow);
        }
      }
    }

    return { worker: this.mapWorker(updatedW as DbRow), releasedTask };
  }

  async sweepExpiredCooldowns(projectId?: string): Promise<WorkerProfile[]> {
    const pid = await this.resolveProjectId(projectId);
    const nowIso = new Date().toISOString();
    const { data, error } = await this.client
      .from('workers')
      .update({ status: 'idle', cooldown_until: null })
      .eq('project_id', pid)
      .eq('status', 'cooldown')
      .lte('cooldown_until', nowIso)
      .select('*');
    if (error) throw new Error(`sweepExpiredCooldowns failed: ${error.message}`);
    return (data ?? []).map((r) => this.mapWorker(r as DbRow));
  }

  async unquarantineWorker(workerId: string): Promise<WorkerProfile> {
    const nowIso = new Date().toISOString();
    const { data, error } = await this.client
      .from('workers')
      .update({
        status: 'idle',
        consecutive_failures: 0,
        active_task_id: null,
        cooldown_until: null,
        last_heartbeat_at: nowIso
      })
      .eq('id', workerId)
      .select('*')
      .single();
    if (error || !data) throw new Error(`unquarantineWorker failed: ${error?.message}`);
    return this.mapWorker(data as DbRow);
  }

  async listTasks(filter?: ListTasksFilter, projectId?: string): Promise<TaskRecord[]> {
    const pid = await this.resolveProjectId(projectId);
    let q = this.client
      .from('tasks')
      .select('*')
      .eq('project_id', pid)
      .order('created_at', { ascending: true });
    if (filter?.status) q = q.eq('status', filter.status);
    if (filter?.parentTaskId) q = q.eq('parent_task_id', filter.parentTaskId);
    if (filter?.department) q = q.eq('department', filter.department);
    const { data, error } = await q;
    if (error) throw new Error(`listTasks failed: ${error.message}`);
    return (data ?? []).map((r) => this.mapTask(r as DbRow));
  }

  async getTask(taskId: string): Promise<TaskRecord | null> {
    const { data, error } = await this.client
      .from('tasks')
      .select('*')
      .eq('id', taskId)
      .maybeSingle();
    if (error) throw new Error(`getTask failed: ${error.message}`);
    return data ? this.mapTask(data as DbRow) : null;
  }

  async createTask(input: CreateTaskInput, projectId?: string): Promise<TaskRecord> {
    const project = await this.getProject(projectId);
    const nowIso = new Date().toISOString();
    const task: TaskRecord = {
      id: randomUUID(),
      projectId: project.id,
      kind: input.kind ?? 'subtask',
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
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const { data, error } = await this.client
      .from('tasks')
      .insert(this.taskToDbRow(task))
      .select('*')
      .single();
    if (error || !data) throw new Error(`createTask failed: ${error?.message}`);
    return this.mapTask(data as DbRow);
  }

  private taskToDbRow(task: TaskRecord): Record<string, unknown> {
    return {
      id: task.id,
      project_id: task.projectId,
      kind: task.kind,
      parent_task_id: task.parentTaskId,
      title: task.title,
      department: task.department,
      target: task.target,
      min_tier: task.minTier,
      output_kind: task.outputKind,
      brief: task.brief,
      brain_keys: task.brainKeys,
      context_bundle_ref: task.contextBundleRef,
      allowed_paths: task.allowedPaths,
      depends_on_task_ids: task.dependsOnTaskIds,
      lease_ttl_sec: task.leaseTtlSec,
      max_retries: task.maxRetries,
      status: task.status,
      assigned_worker_id: task.assignedWorkerId,
      lease_expires_at: task.leaseExpiresAt,
      attempt_count: task.attemptCount,
      deliverable_ref: task.deliverableRef,
      verification_notes: task.verificationNotes,
      created_by: task.createdBy,
      created_at: task.createdAt,
      updated_at: task.updatedAt
    };
  }

  async claimNextTask(projectId: string, workerId: string): Promise<TaskRecord | null> {
    const { data, error } = await this.client.rpc('claim_next_task', {
      p_project_id: projectId,
      p_worker_id: workerId
    });
    if (error) throw new Error(`claim_next_task RPC failed: ${error.message}`);
    const rows = Array.isArray(data) ? data : data ? [data] : [];
    if (rows.length === 0) return null;
    return this.mapTask(rows[0] as DbRow);
  }

  async reapExpiredLeases(projectId?: string): Promise<ReapResult[]> {
    const pid = projectId ?? (await this.resolveProjectId());
    const { data, error } = await this.client.rpc('reap_expired_leases', {
      p_project_id: pid
    });
    if (error) throw new Error(`reap_expired_leases RPC failed: ${error.message}`);
    const rows = (Array.isArray(data) ? data : []) as DbRow[];
    const results: ReapResult[] = [];
    for (const r of rows) {
      const taskId = String(r.task_id);
      const workerId = r.worker_id ? String(r.worker_id) : null;
      const newStatus = String(r.new_status) as TaskStatus;
      let escalationMessage: BoardMessage | undefined;
      if (newStatus === 'escalated') {
        escalationMessage = await this.postBoardMessage(
          {
            room: 'general',
            author: 'hub',
            kind: 'escalation',
            body: `@cto Task ${taskId} escalated: lease expired after max retries.`,
            taskId
          },
          pid
        );
      }
      results.push({ taskId, workerId, newStatus, escalationMessage });
    }
    return results;
  }

  async approveTask(taskId: string, approved: boolean, notes?: string): Promise<ApproveTaskResult> {
    const nowIso = new Date().toISOString();
    const task = await this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const project = await this.getProject(task.projectId);
    const spawnedSubtasks: TaskRecord[] = [];
    let updatedTask: TaskRecord;

    if (task.status === 'pending_approval') {
      const nextStatus: TaskStatus = approved ? 'queued' : 'cancelled';
      const { data, error } = await this.client
        .from('tasks')
        .update({
          status: nextStatus,
          verification_notes: notes ?? task.verificationNotes,
          updated_at: nowIso
        })
        .eq('id', task.id)
        .select('*')
        .single();
      if (error || !data) throw new Error(`approveTask failed: ${error?.message}`);
      updatedTask = this.mapTask(data as DbRow);
    } else if (task.status === 'submitted') {
      const nextStatus: TaskStatus = approved ? 'verified' : 'rejected';
      const { data, error } = await this.client
        .from('tasks')
        .update({
          status: nextStatus,
          verification_notes: notes ?? task.verificationNotes,
          updated_at: nowIso
        })
        .eq('id', task.id)
        .select('*')
        .single();
      if (error || !data) throw new Error(`approveTask failed: ${error?.message}`);
      updatedTask = this.mapTask(data as DbRow);

      if (task.assignedWorkerId) {
        const w = await this.getWorker(task.assignedWorkerId);
        if (w) {
          if (approved) {
            await this.client
              .from('workers')
              .update({ pass_count: w.passCount + 1, consecutive_failures: 0 })
              .eq('id', w.id);
          } else {
            const nextConsec = w.consecutiveFailures + 1;
            const q = nextConsec >= project.quarantineAfterFailures;
            await this.client
              .from('workers')
              .update({
                fail_count: w.failCount + 1,
                consecutive_failures: nextConsec,
                status: q ? 'quarantined' : w.status
              })
              .eq('id', w.id);
          }
        }
      }

      const childStatus: TaskStatus = approved ? 'queued' : 'cancelled';
      const { data: children } = await this.client
        .from('tasks')
        .update({ status: childStatus, updated_at: nowIso })
        .eq('parent_task_id', task.id)
        .eq('status', 'pending_approval')
        .select('*');
      for (const c of children ?? []) {
        spawnedSubtasks.push(this.mapTask(c as DbRow));
      }
    } else if (task.status === 'escalated' || task.status === 'rejected') {
      const patch = approved
        ? {
            status: 'queued',
            assigned_worker_id: null,
            lease_expires_at: null,
            attempt_count: 0,
            verification_notes: notes ?? null,
            updated_at: nowIso
          }
        : {
            status: 'cancelled',
            assigned_worker_id: null,
            lease_expires_at: null,
            verification_notes: notes ?? task.verificationNotes,
            updated_at: nowIso
          };
      const { data, error } = await this.client
        .from('tasks')
        .update(patch)
        .eq('id', task.id)
        .select('*')
        .single();
      if (error || !data) throw new Error(`approveTask failed: ${error?.message}`);
      updatedTask = this.mapTask(data as DbRow);
    } else {
      throw new Error(`Cannot approve/reject task in status '${task.status}'`);
    }

    const msg = await this.postBoardMessage(
      {
        room: 'general',
        author: 'cto',
        kind: 'approval',
        body: `${approved ? 'Approved' : 'Rejected'} task "${task.title}" (${task.id})${notes ? `: ${notes}` : ''}`,
        taskId: task.id,
        deliverableRef: updatedTask.deliverableRef
      },
      task.projectId
    );

    return { task: updatedTask, spawnedSubtasks, boardMessages: [msg] };
  }

  async submitDeliverable(
    taskId: string,
    workerId: string,
    deliverable: Deliverable,
    deliverableRef?: string
  ): Promise<SubmitDeliverableResult> {
    const nowIso = new Date().toISOString();
    const task = await this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const worker = await this.getWorker(workerId);
    if (!worker) throw new Error(`Worker not found: ${workerId}`);

    if (task.status !== 'leased') {
      throw new Error(`Task ${taskId} is not leased (status=${task.status})`);
    }
    if (task.assignedWorkerId && task.assignedWorkerId !== workerId) {
      throw new Error(`Task ${taskId} is leased to another worker`);
    }

    const project = await this.getProject(task.projectId);
    const { data: deptData } = await this.client
      .from('departments')
      .select('*')
      .eq('project_id', task.projectId)
      .eq('name', task.department)
      .maybeSingle();
    const department = deptData ? this.mapDepartment(deptData as DbRow) : null;

    const validation = validateDeliverable(task, deliverable, department, project);
    if (!validation.ok) {
      const nextFail = worker.failCount + 1;
      const nextConsec = worker.consecutiveFailures + 1;
      const quarantined =
        validation.immediateQuarantine || nextConsec >= project.quarantineAfterFailures;
      const nextWorkerStatus: WorkerProfile['status'] = quarantined ? 'quarantined' : 'idle';

      const { data: uw, error: uwErr } = await this.client
        .from('workers')
        .update({
          status: nextWorkerStatus,
          active_task_id: null,
          fail_count: nextFail,
          consecutive_failures: nextConsec,
          last_heartbeat_at: nowIso
        })
        .eq('id', worker.id)
        .select('*')
        .single();
      if (uwErr || !uw) throw new Error(`submitDeliverable worker update failed: ${uwErr?.message}`);

      const escalated = task.attemptCount >= task.maxRetries;
      const nextTaskStatus: TaskStatus = escalated ? 'escalated' : 'queued';
      const { data: ut, error: utErr } = await this.client
        .from('tasks')
        .update({
          status: nextTaskStatus,
          assigned_worker_id: null,
          lease_expires_at: null,
          verification_notes: validation.reason,
          updated_at: nowIso
        })
        .eq('id', task.id)
        .select('*')
        .single();
      if (utErr || !ut) throw new Error(`submitDeliverable task update failed: ${utErr?.message}`);

      const msg = await this.postBoardMessage(
        {
          room: 'general',
          author: 'hub',
          kind: 'escalation',
          body: `@cto Guardrail failure by @${worker.name} on task "${task.title}" (${task.id}): ${validation.reason}${quarantined ? ' [WORKER QUARANTINED]' : ''}`,
          taskId: task.id,
          deliverableRef: deliverableRef ?? null
        },
        task.projectId
      );

      return {
        task: ut ? this.mapTask(ut as DbRow) : { ...task, status: nextTaskStatus },
        worker: uw ? this.mapWorker(uw as DbRow) : { ...worker, status: nextWorkerStatus },
        quarantined,
        spawnedSubtasks: [],
        escalated,
        boardMessages: [msg]
      };
    }

    const isAutonomous = project.governanceMode === 'autonomous';
    const nextTaskStatus: TaskStatus = isAutonomous ? 'verified' : 'submitted';
    const nextPass = isAutonomous ? worker.passCount + 1 : worker.passCount;
    const nextConsec = isAutonomous ? 0 : worker.consecutiveFailures;
    const nextDeliverableRef = deliverableRef ?? task.deliverableRef;
    const nextWorkerStatus: WorkerProfile['status'] =
      worker.status === 'quarantined' ? 'quarantined' : 'idle';

    const { data: uw, error: uwErr } = await this.client
      .from('workers')
      .update({
        status: nextWorkerStatus,
        active_task_id: null,
        pass_count: nextPass,
        consecutive_failures: nextConsec,
        last_heartbeat_at: nowIso
      })
      .eq('id', worker.id)
      .select('*')
      .single();
    if (uwErr || !uw) throw new Error(`submitDeliverable worker update failed: ${uwErr?.message}`);

    const { data: ut, error: utErr } = await this.client
      .from('tasks')
      .update({
        status: nextTaskStatus,
        deliverable_ref: nextDeliverableRef,
        verification_notes: deliverable.summary,
        updated_at: nowIso
      })
      .eq('id', task.id)
      .select('*')
      .single();
    if (utErr || !ut) throw new Error(`submitDeliverable task update failed: ${utErr?.message}`);

    const updatedTask = ut ? this.mapTask(ut as DbRow) : { ...task, status: nextTaskStatus };

    let spawnedSubtasks: TaskRecord[] = [];
    if (
      deliverable.plan &&
      (task.outputKind === 'decomposition_plan' || task.kind === 'mission')
    ) {
      spawnedSubtasks = buildSubtasksFromPlan(
        deliverable.plan,
        updatedTask,
        project,
        worker.name,
        () => randomUUID(),
        nowIso
      );
      if (spawnedSubtasks.length > 0) {
        const { error: subErr } = await this.client
          .from('tasks')
          .insert(spawnedSubtasks.map((s) => this.taskToDbRow(s)));
        if (subErr) throw new Error(`Failed inserting spawned subtasks: ${subErr.message}`);
      }
    }

    const msg = await this.postBoardMessage(
      {
        room: 'general',
        author: worker.name,
        kind: 'deliverable',
        body: `Submitted deliverable for "${task.title}" (${task.id}): ${deliverable.summary}`,
        taskId: task.id,
        deliverableRef: nextDeliverableRef
      },
      task.projectId
    );

    return {
      task: updatedTask,
      worker: uw ? this.mapWorker(uw as DbRow) : { ...worker, status: nextWorkerStatus },
      quarantined: false,
      spawnedSubtasks,
      escalated: false,
      boardMessages: [msg]
    };
  }

  async failTask(taskId: string, workerId: string, reason: string): Promise<FailTaskResult> {
    const nowIso = new Date().toISOString();
    const task = await this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const worker = await this.getWorker(workerId);
    if (!worker) throw new Error(`Worker not found: ${workerId}`);

    if (task.status !== 'leased') {
      throw new Error(`Task ${taskId} is not leased (status=${task.status})`);
    }
    if (task.assignedWorkerId && task.assignedWorkerId !== workerId) {
      throw new Error(`Task ${taskId} is leased to another worker`);
    }

    const project = await this.getProject(task.projectId);

    const nextFail = worker.failCount + 1;
    const nextConsec = worker.consecutiveFailures + 1;
    const quarantined = nextConsec >= project.quarantineAfterFailures;
    const nextWorkerStatus: WorkerProfile['status'] =
      worker.status === 'quarantined' || quarantined ? 'quarantined' : 'idle';

    const { data: uw, error: uwErr } = await this.client
      .from('workers')
      .update({
        status: nextWorkerStatus,
        active_task_id: null,
        fail_count: nextFail,
        consecutive_failures: nextConsec,
        last_heartbeat_at: nowIso
      })
      .eq('id', worker.id)
      .select('*')
      .single();
    if (uwErr || !uw) throw new Error(`failTask worker update failed: ${uwErr?.message}`);

    const escalated = task.attemptCount >= task.maxRetries;
    const nextTaskStatus: TaskStatus = escalated ? 'escalated' : 'queued';
    const { data: ut, error: utErr } = await this.client
      .from('tasks')
      .update({
        status: nextTaskStatus,
        assigned_worker_id: null,
        lease_expires_at: null,
        verification_notes: reason,
        updated_at: nowIso
      })
      .eq('id', task.id)
      .select('*')
      .single();
    if (utErr || !ut) throw new Error(`failTask task update failed: ${utErr?.message}`);

    const boardMessages: BoardMessage[] = [];
    if (quarantined || escalated) {
      boardMessages.push(
        await this.postBoardMessage(
          {
            room: 'general',
            author: 'hub',
            kind: 'escalation',
            body: `@cto Task "${task.title}" (${task.id}) failed by @${worker.name}: ${reason}${quarantined ? ' [WORKER QUARANTINED]' : ''}`,
            taskId: task.id
          },
          task.projectId
        )
      );
    }

    return {
      task: ut ? this.mapTask(ut as DbRow) : { ...task, status: nextTaskStatus },
      worker: uw ? this.mapWorker(uw as DbRow) : { ...worker, status: nextWorkerStatus },
      quarantined,
      escalated,
      boardMessages
    };
  }

  async verifyTask(taskId: string, passed: boolean, notes?: string): Promise<VerifyTaskResult> {
    const nowIso = new Date().toISOString();
    const task = await this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.status !== 'submitted') {
      throw new Error(`Cannot verify task ${taskId} in status '${task.status}'`);
    }
    const project = await this.getProject(task.projectId);
    const nextStatus: TaskStatus = passed ? 'verified' : 'rejected';

    const { data: ut, error } = await this.client
      .from('tasks')
      .update({
        status: nextStatus,
        verification_notes: notes ?? task.verificationNotes,
        updated_at: nowIso
      })
      .eq('id', task.id)
      .select('*')
      .single();
    if (error || !ut) throw new Error(`verifyTask failed: ${error?.message}`);

    let updatedWorker: WorkerProfile | null = null;
    let quarantined = false;
    const boardMessages: BoardMessage[] = [];

    if (task.assignedWorkerId) {
      const worker = await this.getWorker(task.assignedWorkerId);
      if (worker) {
        if (passed) {
          const { data: uw } = await this.client
            .from('workers')
            .update({ pass_count: worker.passCount + 1, consecutive_failures: 0 })
            .eq('id', worker.id)
            .select('*')
            .single();
          updatedWorker = uw ? this.mapWorker(uw as DbRow) : null;
        } else {
          const nextConsec = worker.consecutiveFailures + 1;
          quarantined = nextConsec >= project.quarantineAfterFailures;
          const { data: uw } = await this.client
            .from('workers')
            .update({
              fail_count: worker.failCount + 1,
              consecutive_failures: nextConsec,
              status: quarantined ? 'quarantined' : worker.status,
              active_task_id: quarantined ? null : worker.activeTaskId
            })
            .eq('id', worker.id)
            .select('*')
            .single();
          updatedWorker = uw ? this.mapWorker(uw as DbRow) : null;

          if (quarantined) {
            boardMessages.push(
              await this.postBoardMessage(
                {
                  room: 'general',
                  author: 'hub',
                  kind: 'escalation',
                  body: `@cto Worker @${worker.name} quarantined after ${nextConsec} consecutive verification failures.`,
                  taskId: task.id,
                  deliverableRef: task.deliverableRef
                },
                task.projectId
              )
            );
          }
        }
      }
    }

    const promotedSubtasks: TaskRecord[] = [];
    if (passed && task.kind === 'mission') {
      const { data: children } = await this.client
        .from('tasks')
        .update({ status: 'queued', updated_at: nowIso })
        .eq('parent_task_id', task.id)
        .eq('status', 'pending_approval')
        .select('*');
      for (const c of children ?? []) {
        promotedSubtasks.push(this.mapTask(c as DbRow));
      }
    }

    boardMessages.push(
      await this.postBoardMessage(
        {
          room: 'general',
          author: 'cto',
          kind: 'verification',
          body: `${passed ? 'Verified' : 'Rejected'} task "${task.title}" (${task.id})${notes ? `: ${notes}` : ''}`,
          taskId: task.id,
          deliverableRef: task.deliverableRef
        },
        task.projectId
      )
    );

    return {
      task: this.mapTask(ut as DbRow),
      worker: updatedWorker,
      quarantined,
      promotedSubtasks,
      boardMessages
    };
  }

  async listBrainDocs(projectId?: string): Promise<BrainDoc[]> {
    const pid = await this.resolveProjectId(projectId);
    const { data, error } = await this.client
      .from('brain_docs')
      .select('*')
      .eq('project_id', pid)
      .order('key', { ascending: true });
    if (error) throw new Error(`listBrainDocs failed: ${error.message}`);
    return (data ?? []).map((r) => this.mapBrainDoc(r as DbRow));
  }

  async getBrainDoc(key: string, projectId?: string): Promise<BrainDoc | null> {
    const pid = await this.resolveProjectId(projectId);
    const { data, error } = await this.client
      .from('brain_docs')
      .select('*')
      .eq('project_id', pid)
      .eq('key', key)
      .maybeSingle();
    if (error) throw new Error(`getBrainDoc failed: ${error.message}`);
    return data ? this.mapBrainDoc(data as DbRow) : null;
  }

  async putBrainDoc(
    key: string,
    content: string,
    updatedBy = 'cto',
    projectId?: string
  ): Promise<BrainDoc> {
    const pid = await this.resolveProjectId(projectId);
    const nowIso = new Date().toISOString();
    const existing = await this.getBrainDoc(key, pid);
    const version = existing ? existing.version + 1 : 1;
    const { data, error } = await this.client
      .from('brain_docs')
      .upsert(
        {
          project_id: pid,
          key,
          content,
          version,
          updated_by: updatedBy,
          updated_at: nowIso
        },
        { onConflict: 'project_id,key' }
      )
      .select('*')
      .single();
    if (error || !data) throw new Error(`putBrainDoc failed: ${error?.message}`);
    return this.mapBrainDoc(data as DbRow);
  }

  async listBoardMessages(
    filter?: ListBoardMessagesFilter,
    projectId?: string
  ): Promise<BoardMessage[]> {
    const pid = await this.resolveProjectId(projectId);
    const limit = filter?.limit && filter.limit > 0 ? Math.min(filter.limit, 1000) : 200;
    let q = this.client
      .from('board_messages')
      .select('*')
      .eq('project_id', pid)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (filter?.room) q = q.eq('room', filter.room);
    const { data, error } = await q;
    if (error) throw new Error(`listBoardMessages failed: ${error.message}`);
    return (data ?? []).map((r) => this.mapBoardMessage(r as DbRow)).reverse();
  }

  async postBoardMessage(input: PostBoardMessageInput, projectId?: string): Promise<BoardMessage> {
    const pid = await this.resolveProjectId(projectId);
    const nowIso = new Date().toISOString();
    const mentions = parseMentions(input.body);
    const { data, error } = await this.client
      .from('board_messages')
      .insert({
        id: randomUUID(),
        project_id: pid,
        room: input.room ?? 'general',
        author: input.author,
        kind: input.kind ?? 'chat',
        mentions,
        body: input.body,
        task_id: input.taskId ?? null,
        deliverable_ref: input.deliverableRef ?? null,
        created_at: nowIso
      })
      .select('*')
      .single();
    if (error || !data) throw new Error(`postBoardMessage failed: ${error?.message}`);
    return this.mapBoardMessage(data as DbRow);
  }

  async saveRelayResponse(
    taskId: string,
    workerId: string,
    rawText: string,
    projectId?: string
  ): Promise<RelaySubmissionRecord> {
    const pid = await this.resolveProjectId(projectId);
    const nowIso = new Date().toISOString();
    const { data, error } = await this.client
      .from('relay_responses')
      .insert({
        id: randomUUID(),
        project_id: pid,
        task_id: taskId,
        worker_id: workerId,
        raw_text: rawText,
        created_at: nowIso
      })
      .select('*')
      .single();
    if (error || !data) throw new Error(`saveRelayResponse failed: ${error?.message}`);
    return {
      id: String(data.id),
      projectId: String(data.project_id),
      taskId: String(data.task_id),
      workerId: String(data.worker_id),
      rawText: String(data.raw_text),
      createdAt: String(data.created_at)
    };
  }

  async getRelayResponse(taskId: string): Promise<RelaySubmissionRecord | null> {
    const { data, error } = await this.client
      .from('relay_responses')
      .select('*')
      .eq('task_id', taskId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw new Error(`getRelayResponse failed: ${error.message}`);
    if (!data) return null;
    return {
      id: String(data.id),
      projectId: String(data.project_id),
      taskId: String(data.task_id),
      workerId: String(data.worker_id),
      rawText: String(data.raw_text),
      createdAt: String(data.created_at)
    };
  }

  async getStateSnapshot(projectId?: string): Promise<BackendStateSnapshot> {
    const project = await this.getProject(projectId);
    const [departments, workers, tasks, messages, brainDocs] = await Promise.all([
      this.listDepartments(project.id),
      this.listWorkers(undefined, project.id),
      this.listTasks(undefined, project.id),
      this.listBoardMessages({ limit: 200 }, project.id),
      this.listBrainDocs(project.id)
    ]);
    return {
      project,
      departments,
      workers,
      tasks,
      messages,
      brainKeys: brainDocs.map((d) => d.key)
    };
  }
}
