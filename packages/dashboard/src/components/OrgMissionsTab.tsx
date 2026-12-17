import { useMemo, useState } from 'react';
import type {
  CapabilityTier,
  Department,
  OutputKind,
  ProjectConfig,
  TaskKind,
  TaskRecord,
  TaskStatus,
  WorkflowPackId,
  WorkerProfile
} from '@self-engine/protocol';
import {
  applyWorkflowPack,
  approveTask,
  createDepartment,
  createTask,
  unquarantineWorker,
  verifyTask
} from '../api';
import { DiffViewer } from './DiffViewer';

interface OrgMissionsTabProps {
  project: ProjectConfig | null;
  departments: Department[];
  workers: WorkerProfile[];
  tasks: TaskRecord[];
  brainKeys: string[];
  onRefreshState: () => Promise<void>;
  onNotify: (kind: 'info' | 'error', text: string) => void;
}

const OUTPUT_KINDS: OutputKind[] = [
  'decomposition_plan',
  'git_patch',
  'spec_doc',
  'review',
  'research_report'
];

const TIERS: CapabilityTier[] = ['light', 'standard', 'frontier'];

const TASK_STATUS_FILTERS: Array<TaskStatus | 'all'> = [
  'all',
  'pending_approval',
  'queued',
  'leased',
  'submitted',
  'verified',
  'rejected',
  'escalated',
  'cancelled'
];

export function OrgMissionsTab({
  project,
  departments,
  workers,
  tasks,
  brainKeys,
  onRefreshState,
  onNotify
}: OrgMissionsTabProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [packBusy, setPackBusy] = useState<WorkflowPackId | null>(null);
  const [inspectingRef, setInspectingRef] = useState<{ taskId: string; ref: string; title: string } | null>(null);
  const [taskStatusFilter, setTaskStatusFilter] = useState<TaskStatus | 'all'>('all');
  const [taskSearch, setTaskSearch] = useState('');
  const [collapsedMissions, setCollapsedMissions] = useState<Record<string, boolean>>({});

  // Create Department form
  const [showDeptForm, setShowDeptForm] = useState(false);
  const [deptName, setDeptName] = useState('');
  const [deptDesc, setDeptDesc] = useState('');
  const [deptPaths, setDeptPaths] = useState('');
  const [deptManagerId, setDeptManagerId] = useState('');
  const [deptBusy, setDeptBusy] = useState(false);

  // Assign Mission / Task form
  const [showTaskForm, setShowTaskForm] = useState(false);
  const [taskKind, setTaskKind] = useState<TaskKind>('mission');
  const [taskTitle, setTaskTitle] = useState('');
  const [taskDept, setTaskDept] = useState('');
  const [taskTarget, setTaskTarget] = useState('');
  const [taskTier, setTaskTier] = useState<CapabilityTier>('standard');
  const [taskOutputKind, setTaskOutputKind] = useState<OutputKind>('decomposition_plan');
  const [taskParentId, setTaskParentId] = useState('');
  const [taskAllowedPaths, setTaskAllowedPaths] = useState('');
  const [taskBrainKeys, setTaskBrainKeys] = useState('');
  const [taskBrief, setTaskBrief] = useState('');
  const [taskBusy, setTaskBusy] = useState(false);

  const workerById = useMemo(() => {
    const map = new Map<string, WorkerProfile>();
    for (const w of workers) map.set(w.id, w);
    return map;
  }, [workers]);

  const escalatedTasks = useMemo(
    () => tasks.filter((t) => t.status === 'escalated'),
    [tasks]
  );

  const quarantinedWorkers = useMemo(
    () => workers.filter((w) => w.status === 'quarantined'),
    [workers]
  );

  // Group workers by department for the 3-tier org tree
  const orgBranches = useMemo(() => {
    const deptMap = new Map<string, Department>();
    for (const d of departments) deptMap.set(d.name, d);

    const workersByDept = new Map<string, WorkerProfile[]>();
    for (const d of departments) workersByDept.set(d.name, []);
    for (const w of workers) {
      const list = workersByDept.get(w.department) ?? [];
      list.push(w);
      workersByDept.set(w.department, list);
    }

    const allDeptNames = Array.from(workersByDept.keys()).sort((a, b) => a.localeCompare(b));
    return allDeptNames.map((name) => {
      const dept = deptMap.get(name) ?? null;
      const deptWorkers = (workersByDept.get(name) ?? []).slice().sort((a, b) => {
        const aMgr = a.roles.includes('manager') ? 0 : 1;
        const bMgr = b.roles.includes('manager') ? 0 : 1;
        if (aMgr !== bMgr) return aMgr - bMgr;
        return a.name.localeCompare(b.name);
      });
      const managers = deptWorkers.filter(
        (w) => w.roles.includes('manager') || (dept?.managerWorkerId && w.id === dept.managerWorkerId)
      );
      const teamWorkers = deptWorkers.filter((w) => !managers.some((m) => m.id === w.id));
      return { name, dept, managers, teamWorkers, totalWorkers: deptWorkers.length };
    });
  }, [departments, workers]);

  // Build Mission -> Subtasks hierarchy
  const { missions, subtasksByParent, orphanSubtasks } = useMemo(() => {
    const q = taskSearch.trim().toLowerCase();
    const matchesFilter = (t: TaskRecord) => {
      if (taskStatusFilter !== 'all' && t.status !== taskStatusFilter) return false;
      if (!q) return true;
      return (
        t.title.toLowerCase().includes(q) ||
        t.department.toLowerCase().includes(q) ||
        t.target.toLowerCase().includes(q) ||
        t.brief.toLowerCase().includes(q) ||
        t.id.toLowerCase().includes(q)
      );
    };

    const allMissions = tasks
      .filter((t) => t.kind === 'mission')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const missionIds = new Set(allMissions.map((m) => m.id));

    const childMap = new Map<string, TaskRecord[]>();
    const orphans: TaskRecord[] = [];
    for (const t of tasks) {
      if (t.kind !== 'subtask') continue;
      if (t.parentTaskId && missionIds.has(t.parentTaskId)) {
        const list = childMap.get(t.parentTaskId) ?? [];
        list.push(t);
        childMap.set(t.parentTaskId, list);
      } else if (matchesFilter(t)) {
        orphans.push(t);
      }
    }

    const filteredMissions = allMissions.filter((m) => {
      if (matchesFilter(m)) return true;
      const children = childMap.get(m.id) ?? [];
      return children.some(matchesFilter);
    });

    const filteredChildMap = new Map<string, TaskRecord[]>();
    for (const m of filteredMissions) {
      const children = (childMap.get(m.id) ?? []).filter((c) =>
        taskStatusFilter === 'all' && !q ? true : matchesFilter(c) || matchesFilter(m)
      );
      filteredChildMap.set(m.id, children);
    }

    return {
      missions: filteredMissions,
      subtasksByParent: filteredChildMap,
      orphanSubtasks: orphans
    };
  }, [tasks, taskStatusFilter, taskSearch]);

  const handleApplyPack = async (packId: WorkflowPackId) => {
    setPackBusy(packId);
    try {
      const res = await applyWorkflowPack(packId);
      await onRefreshState();
      onNotify(
        'info',
        `Applied ${packId} pack: ${res.departmentsCreated.length} department(s) created, ${res.brainDocsWritten.length} brain doc(s) written`
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to apply workflow pack');
    } finally {
      setPackBusy(null);
    }
  };

  const handleUnquarantine = async (worker: WorkerProfile) => {
    setBusyId(`w:${worker.id}`);
    try {
      await unquarantineWorker(worker.id);
      await onRefreshState();
      onNotify('info', `Worker ${worker.name} unquarantined`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unquarantine failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleApprove = async (task: TaskRecord, approved: boolean, notes?: string) => {
    setBusyId(`t:${task.id}`);
    try {
      await approveTask(task.id, approved, notes);
      await onRefreshState();
      onNotify('info', `${approved ? 'Approved' : 'Rejected'} task "${task.title}"`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Approve action failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleVerify = async (task: TaskRecord, passed: boolean, notes?: string) => {
    setBusyId(`t:${task.id}`);
    try {
      await verifyTask(task.id, passed, notes);
      await onRefreshState();
      onNotify('info', `${passed ? 'Verified' : 'Rejected'} task "${task.title}"`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Verify action failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleCreateDept = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!deptName.trim()) return;
    setDeptBusy(true);
    try {
      const ownedPaths = deptPaths
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      await createDepartment({
        name: deptName.trim(),
        description: deptDesc.trim(),
        ownedPaths,
        managerWorkerId: deptManagerId || null
      });
      setDeptName('');
      setDeptDesc('');
      setDeptPaths('');
      setDeptManagerId('');
      setShowDeptForm(false);
      await onRefreshState();
      onNotify('info', 'Department created');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to create department');
    } finally {
      setDeptBusy(false);
    }
  };

  const handleCreateTask = async (e: React.FormEvent) => {
    e.preventDefault();
    const resolvedDept = taskDept.trim() || departments[0]?.name || '';
    if (!taskTitle.trim() || !resolvedDept || !taskBrief.trim()) {
      onNotify('error', 'Title, department, and brief are required.');
      return;
    }
    const resolvedTarget =
      taskTarget.trim() ||
      (taskKind === 'mission' ? `@mgr:${resolvedDept}` : `@dept:${resolvedDept}`);
    setTaskBusy(true);
    try {
      await createTask({
        kind: taskKind,
        title: taskTitle.trim(),
        department: resolvedDept,
        target: resolvedTarget,
        minTier: taskTier,
        outputKind: taskOutputKind,
        brief: taskBrief.trim(),
        parentTaskId: taskKind === 'subtask' && taskParentId ? taskParentId : null,
        allowedPaths: taskAllowedPaths
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        brainKeys: taskBrainKeys
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      });
      setTaskTitle('');
      setTaskBrief('');
      setTaskTarget('');
      setTaskAllowedPaths('');
      setTaskBrainKeys('');
      setShowTaskForm(false);
      await onRefreshState();
      onNotify('info', `${taskKind === 'mission' ? 'Mission' : 'Subtask'} queued`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to assign task');
    } finally {
      setTaskBusy(false);
    }
  };

  const renderTaskActions = (task: TaskRecord, childSubtasks: TaskRecord[] = []) => {
    const isBusy = busyId === `t:${task.id}`;
    const hasPendingChildren = childSubtasks.some((c) => c.status === 'pending_approval');

    return (
      <div className="task-actions">
        {task.status === 'pending_approval' && (
          <>
            <button
              type="button"
              className="btn btn-success btn-xs"
              disabled={isBusy}
              onClick={() => handleApprove(task, true)}
            >
              Approve
            </button>
            <button
              type="button"
              className="btn btn-danger btn-xs"
              disabled={isBusy}
              onClick={() => handleApprove(task, false)}
            >
              Reject
            </button>
          </>
        )}

        {task.status === 'submitted' && (task.kind === 'mission' || hasPendingChildren) && (
          <>
            <button
              type="button"
              className="btn btn-success btn-xs"
              disabled={isBusy}
              onClick={() => handleApprove(task, true, 'Plan approved from dashboard')}
            >
              Approve Plan
            </button>
            <button
              type="button"
              className="btn btn-danger btn-xs"
              disabled={isBusy}
              onClick={() => handleApprove(task, false, 'Plan rejected from dashboard')}
            >
              Reject Plan
            </button>
          </>
        )}

        {task.status === 'submitted' && task.kind === 'subtask' && (
          <>
            <button
              type="button"
              className="btn btn-success btn-xs"
              disabled={isBusy}
              onClick={() => handleVerify(task, true, 'Verified from dashboard')}
            >
              Verify Pass
            </button>
            <button
              type="button"
              className="btn btn-danger btn-xs"
              disabled={isBusy}
              onClick={() => handleVerify(task, false, 'Rejected from dashboard')}
            >
              Reject
            </button>
          </>
        )}

        {task.deliverableRef && (
          <button
            type="button"
            className="btn btn-secondary btn-xs"
            onClick={() =>
              setInspectingRef((prev) =>
                prev?.taskId === task.id
                  ? null
                  : { taskId: task.id, ref: task.deliverableRef!, title: task.title }
              )
            }
          >
            {inspectingRef?.taskId === task.id ? 'Hide Deliverable' : 'Inspect Deliverable'}
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="tab-stack">
      {(escalatedTasks.length > 0 || quarantinedWorkers.length > 0) && (
        <section className="escalation-banner" aria-label="CEO Escalation Cards">
          <div className="section-header">
            <div>
              <h2>CEO Escalation Cards</h2>
              <p className="muted-note">
                Immediate attention required for quarantined workers or escalated tasks.
              </p>
            </div>
            <span className="badge badge-danger">
              {quarantinedWorkers.length + escalatedTasks.length} Active
            </span>
          </div>

          <div className="escalation-grid">
            {quarantinedWorkers.map((w) => (
              <div key={w.id} className="escalation-card escalation-worker">
                <div className="escalation-top">
                  <span className="badge badge-danger">QUARANTINED WORKER</span>
                  <span className="badge badge-neutral">{w.department}</span>
                </div>
                <h3>{w.name}</h3>
                <div className="escalation-meta">
                  <span>Device: {w.deviceId}</span>
                  <span>Owner: {w.ownerLabel}</span>
                  <span>
                    Failures: {w.failCount} total / {w.consecutiveFailures} consecutive
                  </span>
                </div>
                <div className="escalation-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busyId === `w:${w.id}`}
                    onClick={() => handleUnquarantine(w)}
                  >
                    {busyId === `w:${w.id}` ? 'Restoring…' : 'Unquarantine Worker'}
                  </button>
                </div>
              </div>
            ))}

            {escalatedTasks.map((t) => (
              <div key={t.id} className="escalation-card escalation-task">
                <div className="escalation-top">
                  <span className="badge badge-danger">ESCALATED {t.kind.toUpperCase()}</span>
                  <span className="badge badge-neutral">{t.department}</span>
                </div>
                <h3>{t.title}</h3>
                <div className="escalation-meta">
                  <span>Target: {t.target}</span>
                  <span>
                    Attempts: {t.attemptCount}/{t.maxRetries}
                  </span>
                  {t.verificationNotes && (
                    <span className="escalation-reason">Reason: {t.verificationNotes}</span>
                  )}
                </div>
                <div className="escalation-actions">
                  <button
                    type="button"
                    className="btn btn-success btn-sm"
                    disabled={busyId === `t:${t.id}`}
                    onClick={() => handleApprove(t, true, 'CEO re-queued escalated task')}
                  >
                    Re-queue
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={busyId === `t:${t.id}`}
                    onClick={() => handleApprove(t, false, 'CEO cancelled escalated task')}
                  >
                    Cancel Task
                  </button>
                  {t.deliverableRef && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() =>
                        setInspectingRef({
                          taskId: t.id,
                          ref: t.deliverableRef!,
                          title: `Escalated: ${t.title}`
                        })
                      }
                    >
                      Inspect Deliverable
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <div className="toolbar-row">
        <div className="toolbar-actions">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setShowTaskForm((v) => !v);
              if (!taskDept && departments[0]) setTaskDept(departments[0].name);
            }}
          >
            {showTaskForm ? 'Close Mission Form' : '+ Assign Mission / Task'}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setShowDeptForm((v) => !v)}
          >
            {showDeptForm ? 'Close Department Form' : '+ Create Department'}
          </button>
        </div>

        <div className="toolbar-actions" aria-label="Apply Workflow Pack">
          <span className="muted-note">Workflow Pack:</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={packBusy !== null}
            onClick={() => void handleApplyPack('software-company')}
          >
            {packBusy === 'software-company' ? 'Applying…' : 'Software Company'}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={packBusy !== null}
            onClick={() => void handleApplyPack('discovery-lab')}
          >
            {packBusy === 'discovery-lab' ? 'Applying…' : 'Discovery Lab'}
          </button>
        </div>
      </div>

      {showDeptForm && (
        <form className="panel form-panel" onSubmit={handleCreateDept}>
          <h3>Create Department</h3>
          <div className="form-grid">
            <label className="field">
              <span>Name</span>
              <input
                className="input"
                type="text"
                placeholder="e.g. backend, frontend, qa"
                value={deptName}
                onChange={(e) => setDeptName(e.target.value)}
                required
              />
            </label>
            <label className="field">
              <span>Owned Paths (comma-separated globs)</span>
              <input
                className="input"
                type="text"
                placeholder="e.g. packages/backend/**, supabase/**"
                value={deptPaths}
                onChange={(e) => setDeptPaths(e.target.value)}
              />
            </label>
            <label className="field">
              <span>Manager Worker (optional)</span>
              <select
                className="input"
                value={deptManagerId}
                onChange={(e) => setDeptManagerId(e.target.value)}
              >
                <option value="">Auto / None</option>
                {workers.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name} ({w.department} · {w.tier})
                  </option>
                ))}
              </select>
            </label>
            <label className="field field-wide">
              <span>Description</span>
              <input
                className="input"
                type="text"
                placeholder="Scope and responsibilities"
                value={deptDesc}
                onChange={(e) => setDeptDesc(e.target.value)}
              />
            </label>
          </div>
          <div className="form-footer">
            <button type="submit" className="btn btn-primary btn-sm" disabled={deptBusy}>
              {deptBusy ? 'Creating…' : 'Create Department'}
            </button>
          </div>
        </form>
      )}

      {showTaskForm && (
        <form className="panel form-panel" onSubmit={handleCreateTask}>
          <h3>Assign Mission / Subtask</h3>
          <div className="form-grid">
            <label className="field">
              <span>Kind</span>
              <select
                className="input"
                value={taskKind}
                onChange={(e) => {
                  const next = e.target.value as TaskKind;
                  setTaskKind(next);
                  setTaskOutputKind(next === 'mission' ? 'decomposition_plan' : 'git_patch');
                }}
              >
                <option value="mission">Mission (Tier-2 Manager)</option>
                <option value="subtask">Direct Subtask (Tier-3 Worker)</option>
              </select>
            </label>
            <label className="field">
              <span>Department</span>
              <input
                className="input"
                list="dept-suggestions"
                placeholder="e.g. backend"
                value={taskDept}
                onChange={(e) => setTaskDept(e.target.value)}
                required
              />
              <datalist id="dept-suggestions">
                {departments.map((d) => (
                  <option key={d.id} value={d.name} />
                ))}
              </datalist>
            </label>
            <label className="field">
              <span>Title</span>
              <input
                className="input"
                type="text"
                placeholder="Implement feature X"
                value={taskTitle}
                onChange={(e) => setTaskTitle(e.target.value)}
                required
              />
            </label>
            <label className="field">
              <span>Target (@mgr:dept, @dept:name, @role:qa, or worker)</span>
              <input
                className="input"
                type="text"
                placeholder={
                  taskDept
                    ? taskKind === 'mission'
                      ? `@mgr:${taskDept}`
                      : `@dept:${taskDept}`
                    : '@mgr:backend'
                }
                value={taskTarget}
                onChange={(e) => setTaskTarget(e.target.value)}
              />
            </label>
            <label className="field">
              <span>Min Tier</span>
              <select
                className="input"
                value={taskTier}
                onChange={(e) => setTaskTier(e.target.value as CapabilityTier)}
              >
                {TIERS.map((tier) => (
                  <option key={tier} value={tier}>
                    {tier}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Output Kind</span>
              <select
                className="input"
                value={taskOutputKind}
                onChange={(e) => setTaskOutputKind(e.target.value as OutputKind)}
              >
                {OUTPUT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </label>
            {taskKind === 'subtask' && (
              <label className="field">
                <span>Parent Mission (optional)</span>
                <select
                  className="input"
                  value={taskParentId}
                  onChange={(e) => setTaskParentId(e.target.value)}
                >
                  <option value="">None (Standalone)</option>
                  {tasks
                    .filter((t) => t.kind === 'mission')
                    .map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.title} ({m.department})
                      </option>
                    ))}
                </select>
              </label>
            )}
            <label className="field">
              <span>Allowed Paths (comma-separated)</span>
              <input
                className="input"
                type="text"
                placeholder="src/**, tests/**"
                value={taskAllowedPaths}
                onChange={(e) => setTaskAllowedPaths(e.target.value)}
              />
            </label>
            <label className="field">
              <span>Brain Keys (comma-separated)</span>
              <input
                className="input"
                type="text"
                placeholder={brainKeys.slice(0, 2).join(', ') || 'architecture, conventions'}
                value={taskBrainKeys}
                onChange={(e) => setTaskBrainKeys(e.target.value)}
              />
            </label>
            <label className="field field-wide">
              <span>Brief / Instructions</span>
              <textarea
                className="input textarea"
                rows={3}
                placeholder="Detailed mission or subtask instructions…"
                value={taskBrief}
                onChange={(e) => setTaskBrief(e.target.value)}
                required
              />
            </label>
          </div>
          <div className="form-footer">
            <button type="submit" className="btn btn-primary btn-sm" disabled={taskBusy}>
              {taskBusy ? 'Submitting…' : 'Submit Task'}
            </button>
          </div>
        </form>
      )}

      {inspectingRef && (
        <DiffViewer
          blobRef={inspectingRef.ref}
          title={`Deliverable: ${inspectingRef.title}`}
          onClose={() => setInspectingRef(null)}
        />
      )}

      <div className="split-layout">
        {/* Left: 3-Tier Org Tree */}
        <section className="panel org-tree-panel">
          <div className="panel-header">
            <h2>3-Tier Swarm Hierarchy</h2>
            <span className="muted-note">{orgBranches.length} depts</span>
          </div>

          <div className="org-root-node">
            <div className="org-tier-badge">TIER 1 · COORDINATOR</div>
            <div className="org-root-title">Antigravity CTO</div>
            <div className="org-root-sub">
              Mode: <strong>{project?.governanceMode ?? '—'}</strong> · Max subtasks:{' '}
              {project?.maxSubtasksPerMission ?? '—'}
            </div>
          </div>

          <div className="org-branches">
            {orgBranches.length === 0 ? (
              <div className="empty-state">
                No departments or workers connected yet. Create a department or start a worker.
              </div>
            ) : (
              orgBranches.map((branch) => (
                <div key={branch.name} className="org-dept-card">
                  <div className="org-dept-header">
                    <div>
                      <div className="org-tier-badge">TIER 2 · DEPARTMENT</div>
                      <strong>{branch.name}</strong>
                    </div>
                    <span className="badge badge-neutral">{branch.totalWorkers} workers</span>
                  </div>

                  {branch.dept?.description && (
                    <div className="org-dept-desc">{branch.dept.description}</div>
                  )}

                  {branch.dept && branch.dept.ownedPaths.length > 0 && (
                    <div className="path-chips">
                      {branch.dept.ownedPaths.map((p) => (
                        <code key={p} className="mono-chip">
                          {p}
                        </code>
                      ))}
                    </div>
                  )}

                  <div className="org-managers">
                    <span className="meta-label">Managers</span>
                    {branch.managers.length === 0 ? (
                      <span className="muted-note">No manager online</span>
                    ) : (
                      <div className="worker-pill-list">
                        {branch.managers.map((m) => (
                          <span key={m.id} className={`worker-node status-${m.status}`}>
                            <span className={`status-dot dot-${m.status}`} />
                            <span className="worker-node-name">{m.name}</span>
                            <span className="tier-mini">{m.tier}</span>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="org-workers">
                    <span className="meta-label">Tier 3 Workers ({branch.teamWorkers.length})</span>
                    {branch.teamWorkers.length === 0 ? (
                      <span className="muted-note">No tier-3 workers</span>
                    ) : (
                      <div className="worker-pill-list">
                        {branch.teamWorkers.slice(0, 18).map((w) => (
                          <span
                            key={w.id}
                            className={`worker-node status-${w.status}`}
                            title={`${w.name} (${w.roles.join(', ')}) · ${w.provider}/${w.model}`}
                          >
                            <span className={`status-dot dot-${w.status}`} />
                            <span className="worker-node-name">{w.name}</span>
                            <span className="tier-mini">{w.roles[0]}</span>
                          </span>
                        ))}
                        {branch.teamWorkers.length > 18 && (
                          <span className="muted-note">
                            +{branch.teamWorkers.length - 18} more (see 100+ Roster)
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        {/* Right: Missions -> Subtasks */}
        <section className="panel missions-panel">
          <div className="panel-header">
            <h2>Missions &amp; Subtasks</h2>
            <input
              type="search"
              className="input input-sm search-inline"
              placeholder="Filter tasks…"
              value={taskSearch}
              onChange={(e) => setTaskSearch(e.target.value)}
            />
          </div>

          <div className="filter-pills">
            {TASK_STATUS_FILTERS.map((st) => (
              <button
                key={st}
                type="button"
                className={`pill-btn ${taskStatusFilter === st ? 'pill-active' : ''}`}
                onClick={() => setTaskStatusFilter(st)}
              >
                {st}
              </button>
            ))}
          </div>

          <div className="mission-list">
            {missions.length === 0 && orphanSubtasks.length === 0 ? (
              <div className="empty-state">
                No tasks match the current filter. Assign a mission above to kick off the swarm.
              </div>
            ) : (
              <>
                {missions.map((mission) => {
                  const children = subtasksByParent.get(mission.id) ?? [];
                  const verifiedCount = children.filter((c) => c.status === 'verified').length;
                  const collapsed = Boolean(collapsedMissions[mission.id]);
                  const assigned = mission.assignedWorkerId
                    ? workerById.get(mission.assignedWorkerId)
                    : null;

                  return (
                    <article key={mission.id} className="mission-card">
                      <div className="mission-header">
                        <div className="mission-title-row">
                          <button
                            type="button"
                            className="collapse-btn"
                            onClick={() =>
                              setCollapsedMissions((prev) => ({
                                ...prev,
                                [mission.id]: !prev[mission.id]
                              }))
                            }
                            aria-expanded={!collapsed}
                          >
                            {collapsed ? '▸' : '▾'}
                          </button>
                          <span className={`badge status-badge-${mission.status}`}>
                            {mission.status}
                          </span>
                          <span className="badge badge-neutral">{mission.department}</span>
                          <h3 className="mission-title">{mission.title}</h3>
                        </div>
                        <div className="mission-right-meta">
                          {children.length > 0 && (
                            <span className="progress-chip">
                              {verifiedCount}/{children.length} verified
                            </span>
                          )}
                          <span className="badge badge-info">{mission.minTier}</span>
                        </div>
                      </div>

                      <div className="mission-meta-line">
                        <span>Target: <code>{mission.target}</code></span>
                        <span>Output: <code>{mission.outputKind}</code></span>
                        {assigned && <span>Assigned: <strong>{assigned.name}</strong></span>}
                        <span>Attempts: {mission.attemptCount}/{mission.maxRetries}</span>
                      </div>

                      <p className="mission-brief">{mission.brief}</p>
                      {mission.verificationNotes && (
                        <div className="notes-box">Notes: {mission.verificationNotes}</div>
                      )}

                      {renderTaskActions(mission, children)}

                      {!collapsed && children.length > 0 && (
                        <div className="subtask-tree">
                          {children.map((sub) => {
                            const subWorker = sub.assignedWorkerId
                              ? workerById.get(sub.assignedWorkerId)
                              : null;
                            return (
                              <div key={sub.id} className="subtask-row">
                                <div className="subtask-top">
                                  <span className={`badge status-badge-${sub.status}`}>
                                    {sub.status}
                                  </span>
                                  <strong className="subtask-title">{sub.title}</strong>
                                  <span className="badge badge-neutral">{sub.target}</span>
                                  <span className="badge badge-info">{sub.outputKind}</span>
                                  {subWorker && (
                                    <span className="muted-note">@{subWorker.name}</span>
                                  )}
                                </div>
                                <div className="subtask-brief">{sub.brief}</div>
                                {sub.allowedPaths.length > 0 && (
                                  <div className="path-chips">
                                    {sub.allowedPaths.map((p) => (
                                      <code key={p} className="mono-chip">
                                        {p}
                                      </code>
                                    ))}
                                  </div>
                                )}
                                {sub.verificationNotes && (
                                  <div className="notes-box">Notes: {sub.verificationNotes}</div>
                                )}
                                {renderTaskActions(sub)}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </article>
                  );
                })}

                {orphanSubtasks.length > 0 && (
                  <article className="mission-card">
                    <div className="mission-header">
                      <h3>Standalone Subtasks ({orphanSubtasks.length})</h3>
                    </div>
                    <div className="subtask-tree">
                      {orphanSubtasks.map((sub) => {
                        const subWorker = sub.assignedWorkerId
                          ? workerById.get(sub.assignedWorkerId)
                          : null;
                        return (
                          <div key={sub.id} className="subtask-row">
                            <div className="subtask-top">
                              <span className={`badge status-badge-${sub.status}`}>
                                {sub.status}
                              </span>
                              <span className="badge badge-neutral">{sub.department}</span>
                              <strong className="subtask-title">{sub.title}</strong>
                              <span className="badge badge-neutral">{sub.target}</span>
                              {subWorker && (
                                <span className="muted-note">@{subWorker.name}</span>
                              )}
                            </div>
                            <div className="subtask-brief">{sub.brief}</div>
                            {renderTaskActions(sub)}
                          </div>
                        );
                      })}
                    </div>
                  </article>
                )}
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
