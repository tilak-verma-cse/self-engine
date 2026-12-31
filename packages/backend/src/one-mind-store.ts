import type { DatabaseSync as DatabaseSyncType, StatementSync } from 'node:sqlite';
import type {
  DiscoveryMission,
  EvidenceRubric,
  MissionStep,
  NeedsYouItemRecord,
  NeedsYouStatus,
  OneMindMission,
  OneMindSeat,
  StageCheckState,
  ToolSafetyDecision
} from '@self-engine/protocol';
import { InMemoryDiscoveryStore, type DiscoveryStore } from './discovery.js';

export { InMemoryDiscoveryStore };

interface SqlRow {
  [key: string]: unknown;
}

export interface OneMindStore {
  withTransaction<T>(fn: () => T): T;
  getMeta(projectId: string, key: string): string | null;
  setMeta(projectId: string, key: string, value: string): void;

  listSeats(projectId: string): OneMindSeat[];
  getSeat(id: string): OneMindSeat | null;
  saveSeat(seat: OneMindSeat): void;
  deleteSeat(id: string): boolean;

  listMissions(projectId: string): OneMindMission[];
  getMission(id: string): OneMindMission | null;
  saveMission(mission: OneMindMission): void;

  listNeedsYou(projectId: string, status?: NeedsYouStatus | 'all'): NeedsYouItemRecord[];
  getNeedsYou(id: string): NeedsYouItemRecord | null;
  saveNeedsYou(item: NeedsYouItemRecord): void;
}

export class SqliteDiscoveryStore implements DiscoveryStore {
  private readonly db: DatabaseSyncType;
  private readonly stmtGet: StatementSync;
  private readonly stmtList: StatementSync;
  private readonly stmtSave: StatementSync;
  private readonly stmtDelete: StatementSync;

  constructor(db: DatabaseSyncType) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS discovery_missions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        stage TEXT NOT NULL,
        status TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_discovery_missions_updated
        ON discovery_missions(updated_at DESC);
    `);
    this.stmtGet = this.db.prepare('SELECT payload FROM discovery_missions WHERE id = ?');
    this.stmtList = this.db.prepare(
      'SELECT payload FROM discovery_missions ORDER BY updated_at DESC'
    );
    this.stmtSave = this.db.prepare(
      `INSERT INTO discovery_missions (
        id, title, prompt, stage, status, payload, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        prompt = excluded.prompt,
        stage = excluded.stage,
        status = excluded.status,
        payload = excluded.payload,
        updated_at = excluded.updated_at`
    );
    this.stmtDelete = this.db.prepare('DELETE FROM discovery_missions WHERE id = ?');
  }

  get(id: string): DiscoveryMission | undefined {
    const row = this.stmtGet.get(id) as SqlRow | undefined;
    if (!row) return undefined;
    return JSON.parse(String(row.payload)) as DiscoveryMission;
  }

  list(): DiscoveryMission[] {
    const rows = this.stmtList.all() as SqlRow[];
    return rows.map((r) => JSON.parse(String(r.payload)) as DiscoveryMission);
  }

  save(mission: DiscoveryMission): void {
    this.stmtSave.run(
      mission.id,
      mission.title,
      mission.prompt,
      mission.stage,
      mission.status,
      JSON.stringify(mission),
      mission.createdAt,
      mission.updatedAt
    );
  }

  delete(id: string): boolean {
    const info = this.stmtDelete.run(id);
    return Number(info.changes ?? 0) > 0;
  }
}

export class SqliteOneMindStore implements OneMindStore {
  private readonly db: DatabaseSyncType;
  private txDepth = 0;

  private readonly stmtGetMeta: StatementSync;
  private readonly stmtSetMeta: StatementSync;
  private readonly stmtListSeats: StatementSync;
  private readonly stmtGetSeat: StatementSync;
  private readonly stmtSaveSeat: StatementSync;
  private readonly stmtDeleteSeat: StatementSync;
  private readonly stmtListMissions: StatementSync;
  private readonly stmtListStepsByProject: StatementSync;
  private readonly stmtGetMission: StatementSync;
  private readonly stmtListStepsByMission: StatementSync;
  private readonly stmtSaveMission: StatementSync;
  private readonly stmtDeleteStepsByMission: StatementSync;
  private readonly stmtInsertStep: StatementSync;
  private readonly stmtListNeedsYouAll: StatementSync;
  private readonly stmtListNeedsYouByStatus: StatementSync;
  private readonly stmtGetNeedsYou: StatementSync;
  private readonly stmtSaveNeedsYou: StatementSync;

  constructor(db: DatabaseSyncType) {
    this.db = db;
    this.initSchema();

    this.stmtGetMeta = this.db.prepare(
      'SELECT value FROM one_mind_meta WHERE project_id = ? AND key = ?'
    );
    this.stmtSetMeta = this.db.prepare(
      `INSERT INTO one_mind_meta (project_id, key, value)
       VALUES (?, ?, ?)
       ON CONFLICT(project_id, key) DO UPDATE SET value = excluded.value`
    );
    this.stmtListSeats = this.db.prepare(
      'SELECT * FROM one_mind_seats WHERE project_id = ? ORDER BY created_at ASC, rowid ASC'
    );
    this.stmtGetSeat = this.db.prepare('SELECT * FROM one_mind_seats WHERE id = ?');
    this.stmtSaveSeat = this.db.prepare(
      `INSERT INTO one_mind_seats (
        id, project_id, name, provider, url, capabilities, source, status,
        tier_rank, assigned_role, assigned_step_id, cooldown_until,
        staged_overlay, live_preview, stage_checks, worker_id, container_id,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        provider = excluded.provider,
        url = excluded.url,
        capabilities = excluded.capabilities,
        source = excluded.source,
        status = excluded.status,
        tier_rank = excluded.tier_rank,
        assigned_role = excluded.assigned_role,
        assigned_step_id = excluded.assigned_step_id,
        cooldown_until = excluded.cooldown_until,
        staged_overlay = excluded.staged_overlay,
        live_preview = excluded.live_preview,
        stage_checks = excluded.stage_checks,
        worker_id = excluded.worker_id,
        container_id = excluded.container_id,
        updated_at = excluded.updated_at`
    );
    this.stmtDeleteSeat = this.db.prepare('DELETE FROM one_mind_seats WHERE id = ?');
    this.stmtListMissions = this.db.prepare(
      'SELECT * FROM one_mind_missions WHERE project_id = ? ORDER BY created_at DESC, rowid DESC'
    );
    this.stmtListStepsByProject = this.db.prepare(
      `SELECT s.* FROM one_mind_mission_steps s
       INNER JOIN one_mind_missions m ON m.id = s.mission_id
       WHERE m.project_id = ?
       ORDER BY s.mission_id ASC, s.order_index ASC`
    );
    this.stmtGetMission = this.db.prepare('SELECT * FROM one_mind_missions WHERE id = ?');
    this.stmtListStepsByMission = this.db.prepare(
      'SELECT * FROM one_mind_mission_steps WHERE mission_id = ? ORDER BY order_index ASC'
    );
    this.stmtSaveMission = this.db.prepare(
      `INSERT INTO one_mind_missions (
        id, project_id, goal, kind, status, discovery_mission_id,
        handoff_swarm_task_id, summary, evidence, contradictions,
        rubric, saved_to_kb, saved_brain_key, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        goal = excluded.goal,
        kind = excluded.kind,
        status = excluded.status,
        discovery_mission_id = excluded.discovery_mission_id,
        handoff_swarm_task_id = excluded.handoff_swarm_task_id,
        summary = excluded.summary,
        evidence = excluded.evidence,
        contradictions = excluded.contradictions,
        rubric = excluded.rubric,
        saved_to_kb = excluded.saved_to_kb,
        saved_brain_key = excluded.saved_brain_key,
        updated_at = excluded.updated_at`
    );
    this.stmtDeleteStepsByMission = this.db.prepare(
      'DELETE FROM one_mind_mission_steps WHERE mission_id = ?'
    );
    this.stmtInsertStep = this.db.prepare(
      `INSERT INTO one_mind_mission_steps (
        id, mission_id, order_index, label, required_capability, role,
        seat_id, seat_name, pinned_seat_id, auto_routed,
        routing_confidence, routing_latency_ms, routing_source,
        status, progress, streamed_result, output_chunks,
        started_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    this.stmtListNeedsYouAll = this.db.prepare(
      'SELECT * FROM one_mind_needs_you WHERE project_id = ? ORDER BY created_at ASC, rowid ASC'
    );
    this.stmtListNeedsYouByStatus = this.db.prepare(
      'SELECT * FROM one_mind_needs_you WHERE project_id = ? AND status = ? ORDER BY created_at ASC, rowid ASC'
    );
    this.stmtGetNeedsYou = this.db.prepare('SELECT * FROM one_mind_needs_you WHERE id = ?');
    this.stmtSaveNeedsYou = this.db.prepare(
      `INSERT INTO one_mind_needs_you (
        id, project_id, kind, status, label, code, seat_id, mission_id,
        step_id, task_id, approval_id, tool_name, tool_tier, tool_args,
        safety_decision, tool_result, decision_note, created_at, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        status = excluded.status,
        label = excluded.label,
        code = excluded.code,
        seat_id = excluded.seat_id,
        mission_id = excluded.mission_id,
        step_id = excluded.step_id,
        task_id = excluded.task_id,
        approval_id = excluded.approval_id,
        tool_name = excluded.tool_name,
        tool_tier = excluded.tool_tier,
        tool_args = excluded.tool_args,
        safety_decision = excluded.safety_decision,
        tool_result = excluded.tool_result,
        decision_note = excluded.decision_note,
        resolved_at = excluded.resolved_at`
    );
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS one_mind_meta (
        project_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY(project_id, key)
      );

      CREATE TABLE IF NOT EXISTS one_mind_seats (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        provider TEXT NOT NULL,
        url TEXT NOT NULL,
        capabilities TEXT NOT NULL,
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        tier_rank INTEGER NOT NULL,
        assigned_role TEXT NULL,
        assigned_step_id TEXT NULL,
        cooldown_until TEXT NULL,
        staged_overlay TEXT NOT NULL,
        live_preview TEXT NOT NULL,
        stage_checks TEXT NOT NULL,
        worker_id TEXT NULL,
        container_id TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_one_mind_seats_project
        ON one_mind_seats(project_id, created_at);

      CREATE TABLE IF NOT EXISTS one_mind_missions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        goal TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        discovery_mission_id TEXT NULL,
        handoff_swarm_task_id TEXT NULL,
        summary TEXT NOT NULL,
        evidence TEXT NOT NULL,
        contradictions TEXT NOT NULL,
        rubric TEXT NULL,
        saved_to_kb INTEGER NOT NULL DEFAULT 0,
        saved_brain_key TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_one_mind_missions_project
        ON one_mind_missions(project_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS one_mind_mission_steps (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL REFERENCES one_mind_missions(id) ON DELETE CASCADE,
        order_index INTEGER NOT NULL,
        label TEXT NOT NULL,
        required_capability TEXT NOT NULL,
        role TEXT NOT NULL,
        seat_id TEXT NULL,
        seat_name TEXT NULL,
        pinned_seat_id TEXT NULL,
        auto_routed INTEGER NOT NULL DEFAULT 1,
        routing_confidence REAL NULL,
        routing_latency_ms INTEGER NULL,
        routing_source TEXT NULL,
        status TEXT NOT NULL,
        progress INTEGER NOT NULL DEFAULT 0,
        streamed_result TEXT NOT NULL DEFAULT '',
        output_chunks TEXT NOT NULL DEFAULT '[]',
        started_at TEXT NULL,
        completed_at TEXT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_one_mind_steps_mission
        ON one_mind_mission_steps(mission_id, order_index ASC);

      CREATE TABLE IF NOT EXISTS one_mind_needs_you (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        label TEXT NOT NULL,
        code TEXT NULL,
        seat_id TEXT NULL,
        mission_id TEXT NULL,
        step_id TEXT NULL,
        task_id TEXT NULL,
        approval_id TEXT NULL,
        tool_name TEXT NULL,
        tool_tier TEXT NULL,
        tool_args TEXT NULL,
        safety_decision TEXT NULL,
        tool_result TEXT NULL,
        decision_note TEXT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_one_mind_needs_you_project_status
        ON one_mind_needs_you(project_id, status, created_at);
    `);
  }

  withTransaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      return fn();
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth++;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  getMeta(projectId: string, key: string): string | null {
    const row = this.stmtGetMeta.get(projectId, key) as SqlRow | undefined;
    return row ? String(row.value) : null;
  }

  setMeta(projectId: string, key: string, value: string): void {
    this.stmtSetMeta.run(projectId, key, value);
  }

  private mapSeat(row: SqlRow): OneMindSeat {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      name: String(row.name),
      provider: String(row.provider) as OneMindSeat['provider'],
      url: String(row.url),
      capabilities: JSON.parse(String(row.capabilities)) as string[],
      source: String(row.source) as OneMindSeat['source'],
      status: String(row.status) as OneMindSeat['status'],
      tierRank: Number(row.tier_rank),
      assignedRole: row.assigned_role ? String(row.assigned_role) : null,
      assignedStepId: row.assigned_step_id ? String(row.assigned_step_id) : null,
      cooldownUntil: row.cooldown_until ? String(row.cooldown_until) : null,
      stagedOverlay: String(row.staged_overlay),
      livePreview: String(row.live_preview),
      stageChecks: JSON.parse(String(row.stage_checks)) as StageCheckState,
      workerId: row.worker_id ? String(row.worker_id) : null,
      containerId: row.container_id ? String(row.container_id) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }

  listSeats(projectId: string): OneMindSeat[] {
    const rows = this.stmtListSeats.all(projectId) as SqlRow[];
    return rows.map((r) => this.mapSeat(r));
  }

  getSeat(id: string): OneMindSeat | null {
    const row = this.stmtGetSeat.get(id) as SqlRow | undefined;
    return row ? this.mapSeat(row) : null;
  }

  saveSeat(seat: OneMindSeat): void {
    this.stmtSaveSeat.run(
      seat.id,
      seat.projectId,
      seat.name,
      seat.provider,
      seat.url,
      JSON.stringify(seat.capabilities),
      seat.source,
      seat.status,
      seat.tierRank,
      seat.assignedRole,
      seat.assignedStepId,
      seat.cooldownUntil,
      seat.stagedOverlay,
      seat.livePreview,
      JSON.stringify(seat.stageChecks),
      seat.workerId ?? null,
      seat.containerId ?? null,
      seat.createdAt,
      seat.updatedAt
    );
  }

  deleteSeat(id: string): boolean {
    const info = this.stmtDeleteSeat.run(id);
    return Number(info.changes ?? 0) > 0;
  }

  private mapStep(row: SqlRow): MissionStep {
    return {
      id: String(row.id),
      missionId: String(row.mission_id),
      orderIndex: Number(row.order_index),
      label: String(row.label),
      requiredCapability: String(row.required_capability),
      role: String(row.role),
      seatId: row.seat_id ? String(row.seat_id) : null,
      seatName: row.seat_name ? String(row.seat_name) : null,
      pinnedSeatId: row.pinned_seat_id ? String(row.pinned_seat_id) : null,
      autoRouted: Number(row.auto_routed) !== 0,
      routingConfidence:
        row.routing_confidence !== null && row.routing_confidence !== undefined
          ? Number(row.routing_confidence)
          : null,
      routingLatencyMs:
        row.routing_latency_ms !== null && row.routing_latency_ms !== undefined
          ? Number(row.routing_latency_ms)
          : null,
      routingSource: row.routing_source
        ? (String(row.routing_source) as MissionStep['routingSource'])
        : null,
      status: String(row.status) as MissionStep['status'],
      progress: Number(row.progress),
      streamedResult: String(row.streamed_result),
      outputChunks: JSON.parse(String(row.output_chunks)) as string[],
      startedAt: row.started_at ? String(row.started_at) : null,
      completedAt: row.completed_at ? String(row.completed_at) : null
    };
  }

  private mapMission(row: SqlRow, steps: MissionStep[]): OneMindMission {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      goal: String(row.goal),
      kind: String(row.kind) as OneMindMission['kind'],
      status: String(row.status) as OneMindMission['status'],
      discoveryMissionId: row.discovery_mission_id ? String(row.discovery_mission_id) : null,
      handoffSwarmTaskId: row.handoff_swarm_task_id ? String(row.handoff_swarm_task_id) : null,
      steps,
      summary: String(row.summary),
      evidence: JSON.parse(String(row.evidence)) as OneMindMission['evidence'],
      contradictions: JSON.parse(String(row.contradictions)) as string[],
      rubric: row.rubric ? (JSON.parse(String(row.rubric)) as EvidenceRubric) : null,
      savedToKb: Number(row.saved_to_kb) !== 0,
      savedBrainKey: row.saved_brain_key ? String(row.saved_brain_key) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }

  listMissions(projectId: string): OneMindMission[] {
    const missionRows = this.stmtListMissions.all(projectId) as SqlRow[];
    if (missionRows.length === 0) return [];

    const allStepRows = this.stmtListStepsByProject.all(projectId) as SqlRow[];
    const stepsByMission = new Map<string, MissionStep[]>();
    for (const sRow of allStepRows) {
      const step = this.mapStep(sRow);
      let list = stepsByMission.get(step.missionId);
      if (!list) {
        list = [];
        stepsByMission.set(step.missionId, list);
      }
      list.push(step);
    }

    return missionRows.map((mRow) => {
      const missionId = String(mRow.id);
      return this.mapMission(mRow, stepsByMission.get(missionId) ?? []);
    });
  }

  getMission(id: string): OneMindMission | null {
    const mRow = this.stmtGetMission.get(id) as SqlRow | undefined;
    if (!mRow) return null;
    const stepRows = this.stmtListStepsByMission.all(id) as SqlRow[];
    return this.mapMission(
      mRow,
      stepRows.map((s) => this.mapStep(s))
    );
  }

  saveMission(mission: OneMindMission): void {
    this.withTransaction(() => {
      this.stmtSaveMission.run(
        mission.id,
        mission.projectId,
        mission.goal,
        mission.kind,
        mission.status,
        mission.discoveryMissionId,
        mission.handoffSwarmTaskId,
        mission.summary,
        JSON.stringify(mission.evidence),
        JSON.stringify(mission.contradictions),
        mission.rubric ? JSON.stringify(mission.rubric) : null,
        mission.savedToKb ? 1 : 0,
        mission.savedBrainKey,
        mission.createdAt,
        mission.updatedAt
      );

      this.stmtDeleteStepsByMission.run(mission.id);
      for (const step of mission.steps) {
        this.stmtInsertStep.run(
          step.id,
          mission.id,
          step.orderIndex,
          step.label,
          step.requiredCapability,
          step.role,
          step.seatId,
          step.seatName,
          step.pinnedSeatId,
          step.autoRouted ? 1 : 0,
          step.routingConfidence,
          step.routingLatencyMs,
          step.routingSource,
          step.status,
          step.progress,
          step.streamedResult,
          JSON.stringify(step.outputChunks),
          step.startedAt,
          step.completedAt
        );
      }
    });
  }

  private mapNeedsYou(row: SqlRow): NeedsYouItemRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      kind: String(row.kind) as NeedsYouItemRecord['kind'],
      status: String(row.status) as NeedsYouItemRecord['status'],
      label: String(row.label),
      code: row.code !== null && row.code !== undefined ? String(row.code) : null,
      seatId: row.seat_id !== null && row.seat_id !== undefined ? String(row.seat_id) : null,
      missionId:
        row.mission_id !== null && row.mission_id !== undefined ? String(row.mission_id) : null,
      stepId: row.step_id !== null && row.step_id !== undefined ? String(row.step_id) : null,
      taskId: row.task_id !== null && row.task_id !== undefined ? String(row.task_id) : null,
      approvalId:
        row.approval_id !== null && row.approval_id !== undefined ? String(row.approval_id) : null,
      toolName:
        row.tool_name !== null && row.tool_name !== undefined ? String(row.tool_name) : null,
      toolTier:
        row.tool_tier !== null && row.tool_tier !== undefined
          ? (String(row.tool_tier) as NeedsYouItemRecord['toolTier'])
          : null,
      toolArgs:
        row.tool_args !== null && row.tool_args !== undefined
          ? (JSON.parse(String(row.tool_args)) as Record<string, unknown>)
          : null,
      safetyDecision:
        row.safety_decision !== null && row.safety_decision !== undefined
          ? (JSON.parse(String(row.safety_decision)) as ToolSafetyDecision)
          : null,
      toolResult:
        row.tool_result !== null && row.tool_result !== undefined
          ? (JSON.parse(String(row.tool_result)) as unknown)
          : undefined,
      decisionNote:
        row.decision_note !== null && row.decision_note !== undefined
          ? String(row.decision_note)
          : null,
      createdAt: String(row.created_at),
      resolvedAt:
        row.resolved_at !== null && row.resolved_at !== undefined ? String(row.resolved_at) : null
    };
  }

  listNeedsYou(projectId: string, status?: NeedsYouStatus | 'all'): NeedsYouItemRecord[] {
    const rows = (
      !status || status === 'all'
        ? this.stmtListNeedsYouAll.all(projectId)
        : this.stmtListNeedsYouByStatus.all(projectId, status)
    ) as SqlRow[];
    return rows.map((r) => this.mapNeedsYou(r));
  }

  getNeedsYou(id: string): NeedsYouItemRecord | null {
    const row = this.stmtGetNeedsYou.get(id) as SqlRow | undefined;
    return row ? this.mapNeedsYou(row) : null;
  }

  saveNeedsYou(item: NeedsYouItemRecord): void {
    this.stmtSaveNeedsYou.run(
      item.id,
      item.projectId,
      item.kind,
      item.status,
      item.label,
      item.code ?? null,
      item.seatId ?? null,
      item.missionId ?? null,
      item.stepId ?? null,
      item.taskId ?? null,
      item.approvalId ?? null,
      item.toolName ?? null,
      item.toolTier ?? null,
      item.toolArgs ? JSON.stringify(item.toolArgs) : null,
      item.safetyDecision ? JSON.stringify(item.safetyDecision) : null,
      item.toolResult !== undefined ? JSON.stringify(item.toolResult) : null,
      item.decisionNote ?? null,
      item.createdAt,
      item.resolvedAt
    );
  }
}

export class InMemoryOneMindStore implements OneMindStore {
  private readonly meta = new Map<string, string>();
  private readonly seats = new Map<string, OneMindSeat>();
  private readonly missions = new Map<string, OneMindMission>();
  private readonly missionOrder: string[] = [];
  private readonly needsYou = new Map<string, NeedsYouItemRecord>();

  withTransaction<T>(fn: () => T): T {
    return fn();
  }

  getMeta(projectId: string, key: string): string | null {
    return this.meta.get(`${projectId}:${key}`) ?? null;
  }

  setMeta(projectId: string, key: string, value: string): void {
    this.meta.set(`${projectId}:${key}`, value);
  }

  listSeats(projectId: string): OneMindSeat[] {
    return Array.from(this.seats.values())
      .filter((s) => s.projectId === projectId)
      .map((s) => structuredClone(s));
  }

  getSeat(id: string): OneMindSeat | null {
    const s = this.seats.get(id);
    return s ? structuredClone(s) : null;
  }

  saveSeat(seat: OneMindSeat): void {
    this.seats.set(seat.id, structuredClone(seat));
  }

  deleteSeat(id: string): boolean {
    return this.seats.delete(id);
  }

  listMissions(projectId: string): OneMindMission[] {
    return [...this.missionOrder]
      .reverse()
      .map((id) => this.missions.get(id))
      .filter((m): m is OneMindMission => Boolean(m && m.projectId === projectId))
      .map((m) => structuredClone(m));
  }

  getMission(id: string): OneMindMission | null {
    const m = this.missions.get(id);
    return m ? structuredClone(m) : null;
  }

  saveMission(mission: OneMindMission): void {
    if (!this.missions.has(mission.id)) {
      this.missionOrder.push(mission.id);
    }
    this.missions.set(mission.id, structuredClone(mission));
  }

  listNeedsYou(projectId: string, status?: NeedsYouStatus | 'all'): NeedsYouItemRecord[] {
    return Array.from(this.needsYou.values())
      .filter((n) => n.projectId === projectId && (!status || status === 'all' || n.status === status))
      .map((n) => structuredClone(n));
  }

  getNeedsYou(id: string): NeedsYouItemRecord | null {
    const n = this.needsYou.get(id);
    return n ? structuredClone(n) : null;
  }

  saveNeedsYou(item: NeedsYouItemRecord): void {
    this.needsYou.set(item.id, structuredClone(item));
  }
}
