import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync as DatabaseSyncType, StatementSync } from 'node:sqlite';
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

interface SqlRow {
  [key: string]: unknown;
}

const sqliteMod = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite') | undefined;
if (!sqliteMod?.DatabaseSync) {
  throw new Error('Node.js 22+ built-in node:sqlite module is required');
}
const { DatabaseSync } = sqliteMod;

export class LocalBackend implements SwarmBackend {
  readonly mode = 'local' as const;
  private readonly db: DatabaseSyncType;
  private readonly stmtCache = new Map<string, StatementSync>();

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.initSchema();
  }

  getDatabase(): DatabaseSyncType {
    return this.db;
  }

  private stmt(sql: string): StatementSync {
    let cached = this.stmtCache.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      this.stmtCache.set(sql, cached);
    }
    return cached;
  }

  close(): void {
    this.stmtCache.clear();
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        governance_mode TEXT NOT NULL,
        max_subtasks_per_mission INTEGER NOT NULL,
        quarantine_after_failures INTEGER NOT NULL,
        default_lease_ttl_sec INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS departments (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        owned_paths TEXT NOT NULL DEFAULT '[]',
        manager_worker_id TEXT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(project_id, name)
      );

      CREATE TABLE IF NOT EXISTS workers (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        device_id TEXT NOT NULL,
        owner_label TEXT NOT NULL,
        owner_email TEXT NULL,
        avatar_url TEXT NULL,
        department TEXT NOT NULL,
        roles TEXT NOT NULL,
        tier TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        max_context_tokens INTEGER NOT NULL,
        status TEXT NOT NULL,
        active_task_id TEXT NULL,
        cooldown_until TEXT NULL,
        pass_count INTEGER NOT NULL DEFAULT 0,
        fail_count INTEGER NOT NULL DEFAULT 0,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_heartbeat_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(project_id, name)
      );

      CREATE INDEX IF NOT EXISTS idx_workers_project_status_dept
        ON workers(project_id, status, department);

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        parent_task_id TEXT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        department TEXT NOT NULL,
        target TEXT NOT NULL,
        min_tier TEXT NOT NULL,
        output_kind TEXT NOT NULL,
        brief TEXT NOT NULL,
        brain_keys TEXT NOT NULL DEFAULT '[]',
        context_bundle_ref TEXT NULL,
        allowed_paths TEXT NOT NULL DEFAULT '[]',
        depends_on_task_ids TEXT NOT NULL DEFAULT '[]',
        lease_ttl_sec INTEGER NOT NULL,
        max_retries INTEGER NOT NULL,
        status TEXT NOT NULL,
        assigned_worker_id TEXT NULL,
        lease_expires_at TEXT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        deliverable_ref TEXT NULL,
        verification_notes TEXT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_project_status_created
        ON tasks(project_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_parent
        ON tasks(parent_task_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_lease_expiry
        ON tasks(status, lease_expires_at);

      CREATE TABLE IF NOT EXISTS brain_docs (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 1,
        updated_by TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(project_id, key)
      );

      CREATE TABLE IF NOT EXISTS board_messages (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        room TEXT NOT NULL,
        author TEXT NOT NULL,
        kind TEXT NOT NULL,
        mentions TEXT NOT NULL DEFAULT '[]',
        body TEXT NOT NULL,
        task_id TEXT NULL,
        deliverable_ref TEXT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_board_messages_project_room_created
        ON board_messages(project_id, room, created_at);

      CREATE TABLE IF NOT EXISTS relay_responses (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        worker_id TEXT NOT NULL,
        raw_text TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  private withImmediateTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  private mapProject(row: SqlRow): ProjectConfig {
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

  private mapDepartment(row: SqlRow): Department {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      name: String(row.name),
      description: String(row.description),
      ownedPaths: JSON.parse(String(row.owned_paths)) as string[],
      managerWorkerId: row.manager_worker_id ? String(row.manager_worker_id) : null,
      createdAt: String(row.created_at)
    };
  }

  private mapWorker(row: SqlRow): WorkerProfile {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      name: String(row.name),
      deviceId: String(row.device_id),
      ownerLabel: String(row.owner_label),
      ownerEmail: row.owner_email ? String(row.owner_email) : null,
      avatarUrl: row.avatar_url ? String(row.avatar_url) : null,
      department: String(row.department),
      roles: JSON.parse(String(row.roles)) as WorkerProfile['roles'],
      tier: String(row.tier) as WorkerProfile['tier'],
      provider: String(row.provider),
      model: String(row.model),
      maxContextTokens: Number(row.max_context_tokens),
      status: String(row.status) as WorkerProfile['status'],
      activeTaskId: row.active_task_id ? String(row.active_task_id) : null,
      cooldownUntil: row.cooldown_until ? String(row.cooldown_until) : null,
      passCount: Number(row.pass_count),
      failCount: Number(row.fail_count),
      consecutiveFailures: Number(row.consecutive_failures),
      lastHeartbeatAt: String(row.last_heartbeat_at),
      createdAt: String(row.created_at)
    };
  }

  private mapTask(row: SqlRow): TaskRecord {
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
      brainKeys: JSON.parse(String(row.brain_keys)) as string[],
      contextBundleRef: row.context_bundle_ref ? String(row.context_bundle_ref) : null,
      allowedPaths: JSON.parse(String(row.allowed_paths)) as string[],
      dependsOnTaskIds: JSON.parse(String(row.depends_on_task_ids)) as string[],
      leaseTtlSec: Number(row.lease_ttl_sec),
      maxRetries: Number(row.max_retries),
      status: String(row.status) as TaskStatus,
      assignedWorkerId: row.assigned_worker_id ? String(row.assigned_worker_id) : null,
      leaseExpiresAt: row.lease_expires_at ? String(row.lease_expires_at) : null,
      attemptCount: Number(row.attempt_count),
      deliverableRef: row.deliverable_ref ? String(row.deliverable_ref) : null,
      verificationNotes: row.verification_notes ? String(row.verification_notes) : null,
      createdBy: String(row.created_by),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }

  private mapBrainDoc(row: SqlRow): BrainDoc {
    return {
      projectId: String(row.project_id),
      key: String(row.key),
      content: String(row.content),
      version: Number(row.version),
      updatedBy: String(row.updated_by),
      updatedAt: String(row.updated_at)
    };
  }

  private mapBoardMessage(row: SqlRow): BoardMessage {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      room: String(row.room),
      author: String(row.author),
      kind: String(row.kind) as BoardMessage['kind'],
      mentions: JSON.parse(String(row.mentions)) as string[],
      body: String(row.body),
      taskId: row.task_id ? String(row.task_id) : null,
      deliverableRef: row.deliverable_ref ? String(row.deliverable_ref) : null,
      createdAt: String(row.created_at)
    };
  }

  private resolveProjectIdSync(projectId?: string): string {
    if (projectId) return projectId;
    const row = this.stmt('SELECT id FROM projects ORDER BY created_at ASC LIMIT 1').get() as
      | SqlRow
      | undefined;
    if (row) return String(row.id);
    const created = this.ensureDefaultProjectSync();
    return created.id;
  }

  private ensureDefaultProjectSync(name = 'Self Engine Project'): ProjectConfig {
    const existing = this.db
      .prepare('SELECT * FROM projects ORDER BY created_at ASC LIMIT 1')
      .get() as SqlRow | undefined;
    if (existing) return this.mapProject(existing);

    const nowIso = new Date().toISOString();
    const project: ProjectConfig = {
      id: 'default',
      name,
      governanceMode: 'supervised',
      maxSubtasksPerMission: 10,
      quarantineAfterFailures: 3,
      defaultLeaseTtlSec: 120,
      createdAt: nowIso
    };
    this.db
      .prepare(
        `INSERT INTO projects (
          id, name, governance_mode, max_subtasks_per_mission,
          quarantine_after_failures, default_lease_ttl_sec, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        project.id,
        project.name,
        project.governanceMode,
        project.maxSubtasksPerMission,
        project.quarantineAfterFailures,
        project.defaultLeaseTtlSec,
        project.createdAt
      );
    return project;
  }

  async ensureDefaultProject(name?: string): Promise<ProjectConfig> {
    return this.withImmediateTx(() => this.ensureDefaultProjectSync(name));
  }

  async getProject(projectId?: string): Promise<ProjectConfig> {
    const pid = this.resolveProjectIdSync(projectId);
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(pid) as SqlRow | undefined;
    if (!row) throw new Error(`Project not found: ${pid}`);
    return this.mapProject(row);
  }

  async updateGovernance(input: GovernanceUpdateInput, projectId?: string): Promise<ProjectConfig> {
    const pid = this.resolveProjectIdSync(projectId);
    const current = await this.getProject(pid);
    const next: ProjectConfig = {
      ...current,
      governanceMode: input.mode,
      maxSubtasksPerMission: input.maxSubtasksPerMission ?? current.maxSubtasksPerMission,
      quarantineAfterFailures: input.quarantineAfterFailures ?? current.quarantineAfterFailures,
      defaultLeaseTtlSec: input.defaultLeaseTtlSec ?? current.defaultLeaseTtlSec
    };
    this.db
      .prepare(
        `UPDATE projects
         SET governance_mode = ?,
             max_subtasks_per_mission = ?,
             quarantine_after_failures = ?,
             default_lease_ttl_sec = ?
         WHERE id = ?`
      )
      .run(
        next.governanceMode,
        next.maxSubtasksPerMission,
        next.quarantineAfterFailures,
        next.defaultLeaseTtlSec,
        pid
      );
    return next;
  }

  async listDepartments(projectId?: string): Promise<Department[]> {
    const pid = this.resolveProjectIdSync(projectId);
    const rows = this.db
      .prepare('SELECT * FROM departments WHERE project_id = ? ORDER BY created_at ASC')
      .all(pid) as SqlRow[];
    return rows.map((r) => this.mapDepartment(r));
  }

  async createDepartment(input: CreateDepartmentInput, projectId?: string): Promise<Department> {
    const pid = this.resolveProjectIdSync(projectId);
    const nowIso = new Date().toISOString();
    const existing = this.db
      .prepare('SELECT * FROM departments WHERE project_id = ? AND name = ?')
      .get(pid, input.name) as SqlRow | undefined;
    if (existing) {
      const updatedOwned = input.ownedPaths ?? JSON.parse(String(existing.owned_paths));
      const updatedDesc = input.description ?? String(existing.description);
      const updatedMgr =
        input.managerWorkerId !== undefined
          ? input.managerWorkerId
          : existing.manager_worker_id
            ? String(existing.manager_worker_id)
            : null;
      this.db
        .prepare(
          `UPDATE departments
           SET description = ?, owned_paths = ?, manager_worker_id = ?
           WHERE id = ?`
        )
        .run(updatedDesc, JSON.stringify(updatedOwned), updatedMgr, String(existing.id));
      const row = this.db
        .prepare('SELECT * FROM departments WHERE id = ?')
        .get(String(existing.id)) as SqlRow;
      return this.mapDepartment(row);
    }

    const dept: Department = {
      id: randomUUID(),
      projectId: pid,
      name: input.name,
      description: input.description ?? '',
      ownedPaths: input.ownedPaths ?? [],
      managerWorkerId: input.managerWorkerId ?? null,
      createdAt: nowIso
    };
    this.db
      .prepare(
        `INSERT INTO departments (id, project_id, name, description, owned_paths, manager_worker_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        dept.id,
        dept.projectId,
        dept.name,
        dept.description,
        JSON.stringify(dept.ownedPaths),
        dept.managerWorkerId,
        dept.createdAt
      );
    return dept;
  }

  async listWorkers(filter?: ListWorkersFilter, projectId?: string): Promise<WorkerProfile[]> {
    const pid = this.resolveProjectIdSync(projectId);
    const clauses = ['project_id = ?'];
    const params: (string | number | null)[] = [pid];
    if (filter?.department) {
      clauses.push('department = ?');
      params.push(filter.department);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const rows = this.db
      .prepare(`SELECT * FROM workers WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC`)
      .all(...params) as SqlRow[];
    let workers = rows.map((r) => this.mapWorker(r));
    if (filter?.role) {
      workers = workers.filter((w) => w.roles.includes(filter.role!));
    }
    return workers;
  }

  async getWorker(workerId: string): Promise<WorkerProfile | null> {
    const row = this.stmt('SELECT * FROM workers WHERE id = ?').get(workerId) as
      | SqlRow
      | undefined;
    return row ? this.mapWorker(row) : null;
  }

  async registerWorker(input: RegisterWorkerInput, projectId?: string): Promise<WorkerProfile> {
    return this.withImmediateTx(() => {
      const pid = this.resolveProjectIdSync(projectId);
      const nowIso = new Date().toISOString();
      const existingRow = this.db
        .prepare('SELECT * FROM workers WHERE project_id = ? AND name = ?')
        .get(pid, input.name) as SqlRow | undefined;

      if (existingRow) {
        const existing = this.mapWorker(existingRow);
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

        const updated: WorkerProfile = {
          ...existing,
          deviceId: input.deviceId ?? existing.deviceId,
          ownerLabel: input.ownerLabel ?? existing.ownerLabel,
          ownerEmail: input.ownerEmail !== undefined ? input.ownerEmail : existing.ownerEmail,
          avatarUrl: input.avatarUrl !== undefined ? input.avatarUrl : existing.avatarUrl,
          department: input.department,
          roles: input.roles,
          tier: input.tier ?? existing.tier,
          provider: input.provider,
          model: input.model ?? existing.model,
          maxContextTokens: input.maxContextTokens ?? existing.maxContextTokens,
          status: nextStatus,
          activeTaskId: null,
          cooldownUntil: nextCooldownUntil,
          lastHeartbeatAt: nowIso
        };

        this.db
          .prepare(
            `UPDATE workers
             SET device_id = ?, owner_label = ?, owner_email = ?, avatar_url = ?,
                 department = ?, roles = ?, tier = ?, provider = ?, model = ?,
                 max_context_tokens = ?, status = ?, active_task_id = NULL,
                 cooldown_until = ?, last_heartbeat_at = ?
             WHERE id = ?`
          )
          .run(
            updated.deviceId,
            updated.ownerLabel,
            updated.ownerEmail,
            updated.avatarUrl,
            updated.department,
            JSON.stringify(updated.roles),
            updated.tier,
            updated.provider,
            updated.model,
            updated.maxContextTokens,
            updated.status,
            updated.cooldownUntil,
            updated.lastHeartbeatAt,
            updated.id
          );
        return updated;
      }

      const created: WorkerProfile = {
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
        lastHeartbeatAt: nowIso,
        createdAt: nowIso
      };

      this.db
        .prepare(
          `INSERT INTO workers (
            id, project_id, name, device_id, owner_label, owner_email, avatar_url,
            department, roles, tier, provider, model, max_context_tokens,
            status, active_task_id, cooldown_until, pass_count, fail_count,
            consecutive_failures, last_heartbeat_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          created.id,
          created.projectId,
          created.name,
          created.deviceId,
          created.ownerLabel,
          created.ownerEmail,
          created.avatarUrl,
          created.department,
          JSON.stringify(created.roles),
          created.tier,
          created.provider,
          created.model,
          created.maxContextTokens,
          created.status,
          created.activeTaskId,
          created.cooldownUntil,
          created.passCount,
          created.failCount,
          created.consecutiveFailures,
          created.lastHeartbeatAt,
          created.createdAt
        );
      return created;
    });
  }

  async heartbeatWorker(
    workerId: string,
    activeTaskId?: string | null
  ): Promise<WorkerProfile> {
    const nowIso = new Date().toISOString();
    const existing = await this.getWorker(workerId);
    if (!existing) throw new Error(`Worker not found: ${workerId}`);

    const nextActiveTaskId = activeTaskId !== undefined ? activeTaskId : existing.activeTaskId;
    this.stmt('UPDATE workers SET last_heartbeat_at = ?, active_task_id = ? WHERE id = ?').run(
      nowIso,
      nextActiveTaskId,
      workerId
    );
    return { ...existing, lastHeartbeatAt: nowIso, activeTaskId: nextActiveTaskId };
  }

  async setWorkerOffline(workerId: string): Promise<WorkerProfile | null> {
    const existing = await this.getWorker(workerId);
    if (!existing) return null;
    if (existing.status === 'quarantined') return existing;
    const nowIso = new Date().toISOString();
    this.stmt("UPDATE workers SET status = 'offline', last_heartbeat_at = ? WHERE id = ?").run(
      nowIso,
      workerId
    );
    return { ...existing, status: 'offline', lastHeartbeatAt: nowIso };
  }

  async cooldownWorker(
    workerId: string,
    retryAfterSec: number,
    _reason: string,
    taskId?: string
  ): Promise<CooldownResult> {
    return this.withImmediateTx(() => {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const cooldownUntil = new Date(nowMs + retryAfterSec * 1000).toISOString();

      const workerRow = this.db.prepare('SELECT * FROM workers WHERE id = ?').get(workerId) as
        | SqlRow
        | undefined;
      if (!workerRow) throw new Error(`Worker not found: ${workerId}`);
      const worker = this.mapWorker(workerRow);

      const nextStatus: WorkerProfile['status'] =
        worker.status === 'quarantined' ? 'quarantined' : 'cooldown';

      this.db
        .prepare(
          `UPDATE workers
           SET status = ?, cooldown_until = ?, active_task_id = NULL, last_heartbeat_at = ?
           WHERE id = ?`
        )
        .run(nextStatus, cooldownUntil, nowIso, workerId);

      const targetTaskId = taskId ?? worker.activeTaskId;
      let releasedTask: TaskRecord | null = null;
      if (targetTaskId) {
        const taskRow = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(targetTaskId) as
          | SqlRow
          | undefined;
        if (taskRow) {
          const t = this.mapTask(taskRow);
          if (
            t.status === 'leased' &&
            (t.assignedWorkerId === workerId || t.assignedWorkerId === null)
          ) {
            const nextAttempt = Math.max(0, t.attemptCount - 1);
            this.db
              .prepare(
                `UPDATE tasks
                 SET status = 'queued',
                     assigned_worker_id = NULL,
                     lease_expires_at = NULL,
                     attempt_count = ?,
                     updated_at = ?
                 WHERE id = ?`
              )
              .run(nextAttempt, nowIso, t.id);
            releasedTask = {
              ...t,
              status: 'queued',
              assignedWorkerId: null,
              leaseExpiresAt: null,
              attemptCount: nextAttempt,
              updatedAt: nowIso
            };
          }
        }
      }

      return {
        worker: {
          ...worker,
          status: nextStatus,
          cooldownUntil,
          activeTaskId: null,
          lastHeartbeatAt: nowIso
        },
        releasedTask
      };
    });
  }

  async sweepExpiredCooldowns(projectId?: string): Promise<WorkerProfile[]> {
    return this.withImmediateTx(() => {
      const nowIso = new Date().toISOString();
      const rows = (
        projectId
          ? this.db
              .prepare(
                `SELECT * FROM workers
                 WHERE project_id = ? AND status = 'cooldown' AND cooldown_until IS NOT NULL AND cooldown_until <= ?`
              )
              .all(projectId, nowIso)
          : this.db
              .prepare(
                `SELECT * FROM workers
                 WHERE status = 'cooldown' AND cooldown_until IS NOT NULL AND cooldown_until <= ?`
              )
              .all(nowIso)
      ) as SqlRow[];

      const updated: WorkerProfile[] = [];
      const stmt = this.db.prepare(
        `UPDATE workers SET status = 'idle', cooldown_until = NULL WHERE id = ?`
      );
      for (const row of rows) {
        const w = this.mapWorker(row);
        stmt.run(w.id);
        updated.push({ ...w, status: 'idle', cooldownUntil: null });
      }
      return updated;
    });
  }

  async unquarantineWorker(workerId: string): Promise<WorkerProfile> {
    return this.withImmediateTx(() => {
      const nowIso = new Date().toISOString();
      const row = this.db.prepare('SELECT * FROM workers WHERE id = ?').get(workerId) as
        | SqlRow
        | undefined;
      if (!row) throw new Error(`Worker not found: ${workerId}`);
      const worker = this.mapWorker(row);
      this.db
        .prepare(
          `UPDATE workers
           SET status = 'idle', consecutive_failures = 0, active_task_id = NULL, cooldown_until = NULL, last_heartbeat_at = ?
           WHERE id = ?`
        )
        .run(nowIso, workerId);
      return {
        ...worker,
        status: 'idle',
        consecutiveFailures: 0,
        activeTaskId: null,
        cooldownUntil: null,
        lastHeartbeatAt: nowIso
      };
    });
  }

  async listTasks(filter?: ListTasksFilter, projectId?: string): Promise<TaskRecord[]> {
    const pid = this.resolveProjectIdSync(projectId);
    const clauses = ['project_id = ?'];
    const params: (string | number | null)[] = [pid];
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.parentTaskId) {
      clauses.push('parent_task_id = ?');
      params.push(filter.parentTaskId);
    }
    if (filter?.department) {
      clauses.push('department = ?');
      params.push(filter.department);
    }
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, id ASC`)
      .all(...params) as SqlRow[];
    return rows.map((r) => this.mapTask(r));
  }

  async getTask(taskId: string): Promise<TaskRecord | null> {
    const row = this.stmt('SELECT * FROM tasks WHERE id = ?').get(taskId) as
      | SqlRow
      | undefined;
    return row ? this.mapTask(row) : null;
  }

  async createTask(input: CreateTaskInput, projectId?: string): Promise<TaskRecord> {
    return this.withImmediateTx(() => {
      const pid = this.resolveProjectIdSync(projectId);
      const projRow = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(pid) as SqlRow;
      const project = this.mapProject(projRow);
      const nowIso = new Date().toISOString();

      const task: TaskRecord = {
        id: randomUUID(),
        projectId: pid,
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

      this.insertTaskRow(task);
      return task;
    });
  }

  private insertTaskRow(task: TaskRecord): void {
    this.db
      .prepare(
        `INSERT INTO tasks (
          id, project_id, kind, parent_task_id, title, department, target,
          min_tier, output_kind, brief, brain_keys, context_bundle_ref,
          allowed_paths, depends_on_task_ids, lease_ttl_sec, max_retries,
          status, assigned_worker_id, lease_expires_at, attempt_count,
          deliverable_ref, verification_notes, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        task.id,
        task.projectId,
        task.kind,
        task.parentTaskId,
        task.title,
        task.department,
        task.target,
        task.minTier,
        task.outputKind,
        task.brief,
        JSON.stringify(task.brainKeys),
        task.contextBundleRef,
        JSON.stringify(task.allowedPaths),
        JSON.stringify(task.dependsOnTaskIds),
        task.leaseTtlSec,
        task.maxRetries,
        task.status,
        task.assignedWorkerId,
        task.leaseExpiresAt,
        task.attemptCount,
        task.deliverableRef,
        task.verificationNotes,
        task.createdBy,
        task.createdAt,
        task.updatedAt
      );
  }

  async claimNextTask(projectId: string, workerId: string): Promise<TaskRecord | null> {
    return this.withImmediateTx(() => {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      const workerRow = this.stmt('SELECT * FROM workers WHERE id = ? AND project_id = ?').get(
        workerId,
        projectId
      ) as SqlRow | undefined;
      if (!workerRow) return null;

      let worker = this.mapWorker(workerRow);
      if (
        worker.status === 'cooldown' &&
        worker.cooldownUntil &&
        worker.cooldownUntil <= nowIso
      ) {
        this.stmt("UPDATE workers SET status = 'idle', cooldown_until = NULL WHERE id = ?").run(
          worker.id
        );
        worker = { ...worker, status: 'idle', cooldownUntil: null };
      }

      if (worker.status !== 'idle') return null;

      const queuedRows = this.stmt(
        `SELECT * FROM tasks
           WHERE project_id = ? AND status = 'queued'
           ORDER BY created_at ASC, id ASC`
      ).all(projectId) as SqlRow[];

      const depStmt = this.stmt('SELECT status FROM tasks WHERE id = ?');
      const isDependencyVerified = (depId: string): boolean => {
        const dep = depStmt.get(depId) as SqlRow | undefined;
        return Boolean(dep && dep.status === 'verified');
      };

      for (const row of queuedRows) {
        const candidate = this.mapTask(row);
        if (!canWorkerClaimTask(worker, candidate, isDependencyVerified)) {
          continue;
        }

        const leaseExpiresAt = new Date(nowMs + candidate.leaseTtlSec * 1000).toISOString();
        const attemptCount = candidate.attemptCount + 1;

        this.stmt(
          `UPDATE tasks
             SET status = 'leased',
                 assigned_worker_id = ?,
                 lease_expires_at = ?,
                 attempt_count = ?,
                 updated_at = ?
             WHERE id = ?`
        ).run(worker.id, leaseExpiresAt, attemptCount, nowIso, candidate.id);

        this.stmt(
          `UPDATE workers
             SET status = 'busy',
                 active_task_id = ?,
                 last_heartbeat_at = ?
             WHERE id = ?`
        ).run(candidate.id, nowIso, worker.id);

        return {
          ...candidate,
          status: 'leased',
          assignedWorkerId: worker.id,
          leaseExpiresAt,
          attemptCount,
          updatedAt: nowIso
        };
      }

      return null;
    });
  }

  async reapExpiredLeases(projectId?: string): Promise<ReapResult[]> {
    return this.withImmediateTx(() => {
      const nowIso = new Date().toISOString();
      const rows = (
        projectId
          ? this.db
              .prepare(
                `SELECT * FROM tasks
                 WHERE project_id = ? AND status = 'leased'
                   AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
                 ORDER BY lease_expires_at ASC`
              )
              .all(projectId, nowIso)
          : this.db
              .prepare(
                `SELECT * FROM tasks
                 WHERE status = 'leased'
                   AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
                 ORDER BY lease_expires_at ASC`
              )
              .all(nowIso)
      ) as SqlRow[];

      const results: ReapResult[] = [];
      for (const row of rows) {
        const task = this.mapTask(row);
        const newStatus: TaskStatus =
          task.attemptCount >= task.maxRetries ? 'escalated' : 'queued';
        const verificationNotes =
          newStatus === 'escalated'
            ? 'Lease expired after max retries'
            : task.verificationNotes;

        this.db
          .prepare(
            `UPDATE tasks
             SET status = ?,
                 assigned_worker_id = NULL,
                 lease_expires_at = NULL,
                 verification_notes = ?,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(newStatus, verificationNotes, nowIso, task.id);

        if (task.assignedWorkerId) {
          this.db
            .prepare(
              `UPDATE workers
               SET active_task_id = NULL,
                   status = CASE WHEN status = 'busy' THEN 'idle' ELSE status END
               WHERE id = ? AND active_task_id = ?`
            )
            .run(task.assignedWorkerId, task.id);
        }

        let escalationMessage: BoardMessage | undefined;
        if (newStatus === 'escalated') {
          escalationMessage = this.insertBoardMessageSync({
            projectId: task.projectId,
            room: 'general',
            author: 'hub',
            kind: 'escalation',
            body: `@cto Task "${task.title}" (${task.id}) escalated: lease expired after ${task.attemptCount} attempts.`,
            taskId: task.id,
            deliverableRef: null,
            createdAt: nowIso
          });
        }

        results.push({
          taskId: task.id,
          workerId: task.assignedWorkerId,
          newStatus,
          escalationMessage
        });
      }

      return results;
    });
  }

  async approveTask(taskId: string, approved: boolean, notes?: string): Promise<ApproveTaskResult> {
    return this.withImmediateTx(() => {
      const nowIso = new Date().toISOString();
      const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as
        | SqlRow
        | undefined;
      if (!row) throw new Error(`Task not found: ${taskId}`);
      const task = this.mapTask(row);
      const projRow = this.db
        .prepare('SELECT * FROM projects WHERE id = ?')
        .get(task.projectId) as SqlRow;
      const project = this.mapProject(projRow);

      const boardMessages: BoardMessage[] = [];
      const spawnedSubtasks: TaskRecord[] = [];
      let updatedTask: TaskRecord;

      if (task.status === 'pending_approval') {
        const nextStatus: TaskStatus = approved ? 'queued' : 'cancelled';
        const nextNotes = notes ?? task.verificationNotes;
        this.db
          .prepare(
            `UPDATE tasks SET status = ?, verification_notes = ?, updated_at = ? WHERE id = ?`
          )
          .run(nextStatus, nextNotes, nowIso, task.id);
        updatedTask = { ...task, status: nextStatus, verificationNotes: nextNotes, updatedAt: nowIso };
      } else if (task.status === 'submitted') {
        const nextStatus: TaskStatus = approved ? 'verified' : 'rejected';
        const nextNotes = notes ?? task.verificationNotes;
        this.db
          .prepare(
            `UPDATE tasks SET status = ?, verification_notes = ?, updated_at = ? WHERE id = ?`
          )
          .run(nextStatus, nextNotes, nowIso, task.id);
        updatedTask = { ...task, status: nextStatus, verificationNotes: nextNotes, updatedAt: nowIso };

        if (task.assignedWorkerId) {
          const wRow = this.db
            .prepare('SELECT * FROM workers WHERE id = ?')
            .get(task.assignedWorkerId) as SqlRow | undefined;
          if (wRow) {
            const w = this.mapWorker(wRow);
            if (approved) {
              this.db
                .prepare(
                  `UPDATE workers SET pass_count = pass_count + 1, consecutive_failures = 0 WHERE id = ?`
                )
                .run(w.id);
            } else {
              const nextFail = w.failCount + 1;
              const nextConsec = w.consecutiveFailures + 1;
              const q = nextConsec >= project.quarantineAfterFailures;
              this.db
                .prepare(
                  `UPDATE workers
                   SET fail_count = ?, consecutive_failures = ?,
                       status = CASE WHEN ? THEN 'quarantined' ELSE status END
                   WHERE id = ?`
                )
                .run(nextFail, nextConsec, q ? 1 : 0, w.id);
            }
          }
        }

        const childRows = this.db
          .prepare(
            `SELECT * FROM tasks WHERE parent_task_id = ? AND status = 'pending_approval' ORDER BY created_at ASC`
          )
          .all(task.id) as SqlRow[];
        const childTargetStatus: TaskStatus = approved ? 'queued' : 'cancelled';
        const updateChild = this.db.prepare(
          `UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?`
        );
        for (const cr of childRows) {
          const child = this.mapTask(cr);
          updateChild.run(childTargetStatus, nowIso, child.id);
          spawnedSubtasks.push({ ...child, status: childTargetStatus, updatedAt: nowIso });
        }
      } else if (task.status === 'escalated' || task.status === 'rejected') {
        if (approved) {
          const nextNotes = notes ?? null;
          this.db
            .prepare(
              `UPDATE tasks
               SET status = 'queued',
                   assigned_worker_id = NULL,
                   lease_expires_at = NULL,
                   attempt_count = 0,
                   verification_notes = ?,
                   updated_at = ?
               WHERE id = ?`
            )
            .run(nextNotes, nowIso, task.id);
          updatedTask = {
            ...task,
            status: 'queued',
            assignedWorkerId: null,
            leaseExpiresAt: null,
            attemptCount: 0,
            verificationNotes: nextNotes,
            updatedAt: nowIso
          };
        } else {
          const nextNotes = notes ?? task.verificationNotes;
          this.db
            .prepare(
              `UPDATE tasks
               SET status = 'cancelled',
                   assigned_worker_id = NULL,
                   lease_expires_at = NULL,
                   verification_notes = ?,
                   updated_at = ?
               WHERE id = ?`
            )
            .run(nextNotes, nowIso, task.id);
          updatedTask = {
            ...task,
            status: 'cancelled',
            assignedWorkerId: null,
            leaseExpiresAt: null,
            verificationNotes: nextNotes,
            updatedAt: nowIso
          };
        }
      } else {
        throw new Error(`Cannot approve/reject task in status '${task.status}'`);
      }

      boardMessages.push(
        this.insertBoardMessageSync({
          projectId: task.projectId,
          room: 'general',
          author: 'cto',
          kind: 'approval',
          body: `${approved ? 'Approved' : 'Rejected'} task "${task.title}" (${task.id})${notes ? `: ${notes}` : ''}`,
          taskId: task.id,
          deliverableRef: updatedTask.deliverableRef,
          createdAt: nowIso
        })
      );

      return { task: updatedTask, spawnedSubtasks, boardMessages };
    });
  }

  async submitDeliverable(
    taskId: string,
    workerId: string,
    deliverable: Deliverable,
    deliverableRef?: string
  ): Promise<SubmitDeliverableResult> {
    return this.withImmediateTx(() => {
      const nowIso = new Date().toISOString();
      const taskRow = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as
        | SqlRow
        | undefined;
      if (!taskRow) throw new Error(`Task not found: ${taskId}`);
      const task = this.mapTask(taskRow);

      const workerRow = this.db.prepare('SELECT * FROM workers WHERE id = ?').get(workerId) as
        | SqlRow
        | undefined;
      if (!workerRow) throw new Error(`Worker not found: ${workerId}`);
      const worker = this.mapWorker(workerRow);

      if (task.status !== 'leased') {
        throw new Error(`Task ${taskId} is not leased (status=${task.status})`);
      }
      if (task.assignedWorkerId && task.assignedWorkerId !== workerId) {
        throw new Error(`Task ${taskId} is leased to another worker`);
      }

      const projRow = this.db
        .prepare('SELECT * FROM projects WHERE id = ?')
        .get(task.projectId) as SqlRow;
      const project = this.mapProject(projRow);

      const deptRow = this.db
        .prepare('SELECT * FROM departments WHERE project_id = ? AND name = ?')
        .get(task.projectId, task.department) as SqlRow | undefined;
      const department = deptRow ? this.mapDepartment(deptRow) : null;

      const validation = validateDeliverable(task, deliverable, department, project);
      const boardMessages: BoardMessage[] = [];

      if (!validation.ok) {
        const nextFailCount = worker.failCount + 1;
        const nextConsec = worker.consecutiveFailures + 1;
        const quarantined =
          validation.immediateQuarantine || nextConsec >= project.quarantineAfterFailures;
        const nextWorkerStatus: WorkerProfile['status'] = quarantined ? 'quarantined' : 'idle';

        this.db
          .prepare(
            `UPDATE workers
             SET status = ?, active_task_id = NULL, fail_count = ?,
                 consecutive_failures = ?, last_heartbeat_at = ?
             WHERE id = ?`
          )
          .run(nextWorkerStatus, nextFailCount, nextConsec, nowIso, worker.id);

        const escalated = task.attemptCount >= task.maxRetries;
        const nextTaskStatus: TaskStatus = escalated ? 'escalated' : 'queued';

        this.db
          .prepare(
            `UPDATE tasks
             SET status = ?, assigned_worker_id = NULL, lease_expires_at = NULL,
                 verification_notes = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(nextTaskStatus, validation.reason, nowIso, task.id);

        boardMessages.push(
          this.insertBoardMessageSync({
            projectId: task.projectId,
            room: 'general',
            author: 'hub',
            kind: 'escalation',
            body: `@cto Guardrail failure by @${worker.name} on task "${task.title}" (${task.id}): ${validation.reason}${quarantined ? ' [WORKER QUARANTINED]' : ''}`,
            taskId: task.id,
            deliverableRef: deliverableRef ?? null,
            createdAt: nowIso
          })
        );

        return {
          task: {
            ...task,
            status: nextTaskStatus,
            assignedWorkerId: null,
            leaseExpiresAt: null,
            verificationNotes: validation.reason,
            updatedAt: nowIso
          },
          worker: {
            ...worker,
            status: nextWorkerStatus,
            activeTaskId: null,
            failCount: nextFailCount,
            consecutiveFailures: nextConsec,
            lastHeartbeatAt: nowIso
          },
          quarantined,
          spawnedSubtasks: [],
          escalated,
          boardMessages
        };
      }

      const isAutonomous = project.governanceMode === 'autonomous';
      const nextTaskStatus: TaskStatus = isAutonomous ? 'verified' : 'submitted';
      const nextPassCount = isAutonomous ? worker.passCount + 1 : worker.passCount;
      const nextConsec = isAutonomous ? 0 : worker.consecutiveFailures;
      const nextDeliverableRef = deliverableRef ?? task.deliverableRef;
      const nextWorkerStatus: WorkerProfile['status'] =
        worker.status === 'quarantined' ? 'quarantined' : 'idle';

      this.db
        .prepare(
          `UPDATE workers
           SET status = ?, active_task_id = NULL, pass_count = ?,
               consecutive_failures = ?, last_heartbeat_at = ?
           WHERE id = ?`
        )
        .run(nextWorkerStatus, nextPassCount, nextConsec, nowIso, worker.id);

      this.db
        .prepare(
          `UPDATE tasks
           SET status = ?, deliverable_ref = ?, verification_notes = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(nextTaskStatus, nextDeliverableRef, deliverable.summary, nowIso, task.id);

      const updatedTask: TaskRecord = {
        ...task,
        status: nextTaskStatus,
        deliverableRef: nextDeliverableRef,
        verificationNotes: deliverable.summary,
        updatedAt: nowIso
      };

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
        for (const st of spawnedSubtasks) {
          this.insertTaskRow(st);
        }
      }

      boardMessages.push(
        this.insertBoardMessageSync({
          projectId: task.projectId,
          room: 'general',
          author: worker.name,
          kind: 'deliverable',
          body: `Submitted deliverable for "${task.title}" (${task.id}): ${deliverable.summary}`,
          taskId: task.id,
          deliverableRef: nextDeliverableRef,
          createdAt: nowIso
        })
      );

      return {
        task: updatedTask,
        worker: {
          ...worker,
          status: nextWorkerStatus,
          activeTaskId: null,
          passCount: nextPassCount,
          consecutiveFailures: nextConsec,
          lastHeartbeatAt: nowIso
        },
        quarantined: false,
        spawnedSubtasks,
        escalated: false,
        boardMessages
      };
    });
  }

  async failTask(taskId: string, workerId: string, reason: string): Promise<FailTaskResult> {
    return this.withImmediateTx(() => {
      const nowIso = new Date().toISOString();
      const taskRow = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as
        | SqlRow
        | undefined;
      if (!taskRow) throw new Error(`Task not found: ${taskId}`);
      const task = this.mapTask(taskRow);

      const workerRow = this.db.prepare('SELECT * FROM workers WHERE id = ?').get(workerId) as
        | SqlRow
        | undefined;
      if (!workerRow) throw new Error(`Worker not found: ${workerId}`);
      const worker = this.mapWorker(workerRow);

      if (task.status !== 'leased') {
        throw new Error(`Task ${taskId} is not leased (status=${task.status})`);
      }
      if (task.assignedWorkerId && task.assignedWorkerId !== workerId) {
        throw new Error(`Task ${taskId} is leased to another worker`);
      }

      const projRow = this.db
        .prepare('SELECT * FROM projects WHERE id = ?')
        .get(task.projectId) as SqlRow;
      const project = this.mapProject(projRow);

      const nextFailCount = worker.failCount + 1;
      const nextConsec = worker.consecutiveFailures + 1;
      const quarantined = nextConsec >= project.quarantineAfterFailures;
      const nextWorkerStatus: WorkerProfile['status'] =
        worker.status === 'quarantined' || quarantined ? 'quarantined' : 'idle';

      this.db
        .prepare(
          `UPDATE workers
           SET status = ?, active_task_id = NULL, fail_count = ?,
               consecutive_failures = ?, last_heartbeat_at = ?
           WHERE id = ?`
        )
        .run(nextWorkerStatus, nextFailCount, nextConsec, nowIso, worker.id);

      const escalated = task.attemptCount >= task.maxRetries;
      const nextTaskStatus: TaskStatus = escalated ? 'escalated' : 'queued';

      this.db
        .prepare(
          `UPDATE tasks
           SET status = ?, assigned_worker_id = NULL, lease_expires_at = NULL,
               verification_notes = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(nextTaskStatus, reason, nowIso, task.id);

      const boardMessages: BoardMessage[] = [];
      if (quarantined || escalated) {
        boardMessages.push(
          this.insertBoardMessageSync({
            projectId: task.projectId,
            room: 'general',
            author: 'hub',
            kind: 'escalation',
            body: `@cto Task "${task.title}" (${task.id}) failed by @${worker.name}: ${reason}${quarantined ? ' [WORKER QUARANTINED]' : ''}`,
            taskId: task.id,
            deliverableRef: null,
            createdAt: nowIso
          })
        );
      }

      return {
        task: {
          ...task,
          status: nextTaskStatus,
          assignedWorkerId: null,
          leaseExpiresAt: null,
          verificationNotes: reason,
          updatedAt: nowIso
        },
        worker: {
          ...worker,
          status: nextWorkerStatus,
          activeTaskId: null,
          failCount: nextFailCount,
          consecutiveFailures: nextConsec,
          lastHeartbeatAt: nowIso
        },
        quarantined,
        escalated,
        boardMessages
      };
    });
  }

  async verifyTask(taskId: string, passed: boolean, notes?: string): Promise<VerifyTaskResult> {
    return this.withImmediateTx(() => {
      const nowIso = new Date().toISOString();
      const taskRow = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as
        | SqlRow
        | undefined;
      if (!taskRow) throw new Error(`Task not found: ${taskId}`);
      const task = this.mapTask(taskRow);
      if (task.status !== 'submitted') {
        throw new Error(`Cannot verify task ${taskId} in status '${task.status}'`);
      }

      const projRow = this.db
        .prepare('SELECT * FROM projects WHERE id = ?')
        .get(task.projectId) as SqlRow;
      const project = this.mapProject(projRow);

      const nextTaskStatus: TaskStatus = passed ? 'verified' : 'rejected';
      const nextNotes = notes ?? task.verificationNotes;

      this.db
        .prepare(
          `UPDATE tasks SET status = ?, verification_notes = ?, updated_at = ? WHERE id = ?`
        )
        .run(nextTaskStatus, nextNotes, nowIso, task.id);

      let updatedWorker: WorkerProfile | null = null;
      let quarantined = false;
      const boardMessages: BoardMessage[] = [];

      if (task.assignedWorkerId) {
        const wRow = this.db
          .prepare('SELECT * FROM workers WHERE id = ?')
          .get(task.assignedWorkerId) as SqlRow | undefined;
        if (wRow) {
          const worker = this.mapWorker(wRow);
          if (passed) {
            const nextPass = worker.passCount + 1;
            this.db
              .prepare(
                `UPDATE workers SET pass_count = ?, consecutive_failures = 0 WHERE id = ?`
              )
              .run(nextPass, worker.id);
            updatedWorker = { ...worker, passCount: nextPass, consecutiveFailures: 0 };
          } else {
            const nextFail = worker.failCount + 1;
            const nextConsec = worker.consecutiveFailures + 1;
            quarantined = nextConsec >= project.quarantineAfterFailures;
            const nextStatus: WorkerProfile['status'] = quarantined
              ? 'quarantined'
              : worker.status;
            this.db
              .prepare(
                `UPDATE workers
                 SET fail_count = ?, consecutive_failures = ?, status = ?,
                     active_task_id = CASE WHEN ? THEN NULL ELSE active_task_id END
                 WHERE id = ?`
              )
              .run(nextFail, nextConsec, nextStatus, quarantined ? 1 : 0, worker.id);
            updatedWorker = {
              ...worker,
              failCount: nextFail,
              consecutiveFailures: nextConsec,
              status: nextStatus,
              activeTaskId: quarantined ? null : worker.activeTaskId
            };

            if (quarantined) {
              boardMessages.push(
                this.insertBoardMessageSync({
                  projectId: task.projectId,
                  room: 'general',
                  author: 'hub',
                  kind: 'escalation',
                  body: `@cto Worker @${worker.name} quarantined after ${nextConsec} consecutive verification failures.`,
                  taskId: task.id,
                  deliverableRef: task.deliverableRef,
                  createdAt: nowIso
                })
              );
            }
          }
        }
      }

      const promotedSubtasks: TaskRecord[] = [];
      if (passed && task.kind === 'mission') {
        const childRows = this.db
          .prepare(
            `SELECT * FROM tasks WHERE parent_task_id = ? AND status = 'pending_approval' ORDER BY created_at ASC`
          )
          .all(task.id) as SqlRow[];
        const updateChild = this.db.prepare(
          `UPDATE tasks SET status = 'queued', updated_at = ? WHERE id = ?`
        );
        for (const cr of childRows) {
          const child = this.mapTask(cr);
          updateChild.run(nowIso, child.id);
          promotedSubtasks.push({ ...child, status: 'queued', updatedAt: nowIso });
        }
      }

      boardMessages.push(
        this.insertBoardMessageSync({
          projectId: task.projectId,
          room: 'general',
          author: 'cto',
          kind: 'verification',
          body: `${passed ? 'Verified' : 'Rejected'} task "${task.title}" (${task.id})${notes ? `: ${notes}` : ''}`,
          taskId: task.id,
          deliverableRef: task.deliverableRef,
          createdAt: nowIso
        })
      );

      return {
        task: {
          ...task,
          status: nextTaskStatus,
          verificationNotes: nextNotes,
          updatedAt: nowIso
        },
        worker: updatedWorker,
        quarantined,
        promotedSubtasks,
        boardMessages
      };
    });
  }

  async listBrainDocs(projectId?: string): Promise<BrainDoc[]> {
    const pid = this.resolveProjectIdSync(projectId);
    const rows = this.db
      .prepare('SELECT * FROM brain_docs WHERE project_id = ? ORDER BY key ASC')
      .all(pid) as SqlRow[];
    return rows.map((r) => this.mapBrainDoc(r));
  }

  async getBrainDoc(key: string, projectId?: string): Promise<BrainDoc | null> {
    const pid = this.resolveProjectIdSync(projectId);
    const row = this.db
      .prepare('SELECT * FROM brain_docs WHERE project_id = ? AND key = ?')
      .get(pid, key) as SqlRow | undefined;
    return row ? this.mapBrainDoc(row) : null;
  }

  async putBrainDoc(
    key: string,
    content: string,
    updatedBy = 'cto',
    projectId?: string
  ): Promise<BrainDoc> {
    return this.withImmediateTx(() => {
      const pid = this.resolveProjectIdSync(projectId);
      const nowIso = new Date().toISOString();
      const existing = this.db
        .prepare('SELECT * FROM brain_docs WHERE project_id = ? AND key = ?')
        .get(pid, key) as SqlRow | undefined;

      if (existing) {
        const nextVersion = Number(existing.version) + 1;
        this.db
          .prepare(
            `UPDATE brain_docs
             SET content = ?, version = ?, updated_by = ?, updated_at = ?
             WHERE project_id = ? AND key = ?`
          )
          .run(content, nextVersion, updatedBy, nowIso, pid, key);
        return {
          projectId: pid,
          key,
          content,
          version: nextVersion,
          updatedBy,
          updatedAt: nowIso
        };
      }

      const doc: BrainDoc = {
        projectId: pid,
        key,
        content,
        version: 1,
        updatedBy,
        updatedAt: nowIso
      };
      this.db
        .prepare(
          `INSERT INTO brain_docs (project_id, key, content, version, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(doc.projectId, doc.key, doc.content, doc.version, doc.updatedBy, doc.updatedAt);
      return doc;
    });
  }

  private insertBoardMessageSync(input: {
    projectId: string;
    room: string;
    author: string;
    kind: BoardMessage['kind'];
    body: string;
    taskId: string | null;
    deliverableRef: string | null;
    createdAt: string;
  }): BoardMessage {
    const msg: BoardMessage = {
      id: randomUUID(),
      projectId: input.projectId,
      room: input.room,
      author: input.author,
      kind: input.kind,
      mentions: parseMentions(input.body),
      body: input.body,
      taskId: input.taskId,
      deliverableRef: input.deliverableRef,
      createdAt: input.createdAt
    };

    this.db
      .prepare(
        `INSERT INTO board_messages (
          id, project_id, room, author, kind, mentions, body, task_id, deliverable_ref, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        msg.id,
        msg.projectId,
        msg.room,
        msg.author,
        msg.kind,
        JSON.stringify(msg.mentions),
        msg.body,
        msg.taskId,
        msg.deliverableRef,
        msg.createdAt
      );
    return msg;
  }

  async listBoardMessages(
    filter?: ListBoardMessagesFilter,
    projectId?: string
  ): Promise<BoardMessage[]> {
    const pid = this.resolveProjectIdSync(projectId);
    const clauses = ['project_id = ?'];
    const params: (string | number)[] = [pid];
    if (filter?.room) {
      clauses.push('room = ?');
      params.push(filter.room);
    }
    const limit = filter?.limit && filter.limit > 0 ? Math.min(filter.limit, 1000) : 200;
    const rows = this.db
      .prepare(
        `SELECT * FROM board_messages
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at DESC LIMIT ?`
      )
      .all(...params, limit) as SqlRow[];
    return rows.map((r) => this.mapBoardMessage(r)).reverse();
  }

  async postBoardMessage(input: PostBoardMessageInput, projectId?: string): Promise<BoardMessage> {
    const pid = this.resolveProjectIdSync(projectId);
    const nowIso = new Date().toISOString();
    return this.insertBoardMessageSync({
      projectId: pid,
      room: input.room ?? 'general',
      author: input.author,
      kind: input.kind ?? 'chat',
      body: input.body,
      taskId: input.taskId ?? null,
      deliverableRef: input.deliverableRef ?? null,
      createdAt: nowIso
    });
  }

  async saveRelayResponse(
    taskId: string,
    workerId: string,
    rawText: string,
    projectId?: string
  ): Promise<RelaySubmissionRecord> {
    const pid = this.resolveProjectIdSync(projectId);
    const nowIso = new Date().toISOString();
    const record: RelaySubmissionRecord = {
      id: randomUUID(),
      projectId: pid,
      taskId,
      workerId,
      rawText,
      createdAt: nowIso
    };
    this.db
      .prepare(
        `INSERT INTO relay_responses (id, project_id, task_id, worker_id, raw_text, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.projectId,
        record.taskId,
        record.workerId,
        record.rawText,
        record.createdAt
      );
    return record;
  }

  async getRelayResponse(taskId: string): Promise<RelaySubmissionRecord | null> {
    const row = this.db
      .prepare(
        `SELECT * FROM relay_responses WHERE task_id = ? ORDER BY created_at DESC LIMIT 1`
      )
      .get(taskId) as SqlRow | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      taskId: String(row.task_id),
      workerId: String(row.worker_id),
      rawText: String(row.raw_text),
      createdAt: String(row.created_at)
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
