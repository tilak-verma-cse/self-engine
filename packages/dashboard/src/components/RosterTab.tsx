import { useMemo, useState } from 'react';
import type {
  CapabilityTier,
  Department,
  WorkerProfile,
  WorkerRole,
  WorkerStatus
} from '@self-engine/protocol';
import { unquarantineWorker, type AuthUser } from '../api';
import { JoinSeatModal } from './JoinSeatModal';

interface RosterTabProps {
  workers: WorkerProfile[];
  departments: Department[];
  user: AuthUser | null;
  browserSeat: WorkerProfile | null;
  onSeatJoined: (worker: WorkerProfile) => Promise<void> | void;
  onLeaveSeat: () => void;
  onGoToRelay: () => void;
  onRefreshState: () => Promise<void>;
  onNotify: (kind: 'info' | 'error', text: string) => void;
}

const WORKER_STATUSES: Array<WorkerStatus | 'all'> = [
  'all',
  'idle',
  'busy',
  'cooldown',
  'quarantined',
  'offline'
];

const WORKER_TIERS: Array<CapabilityTier | 'all'> = ['all', 'frontier', 'standard', 'light'];

const WORKER_ROLES: Array<WorkerRole | 'all'> = [
  'all',
  'manager',
  'architect',
  'engineer',
  'qa',
  'reviewer',
  'researcher',
  'cto'
];

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.round((Date.now() - ts) / 1000);
  if (Math.abs(diffSec) < 5) return 'just now';
  if (diffSec >= 0) {
    if (diffSec < 60) return `${diffSec}s ago`;
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    return `${Math.floor(diffSec / 3600)}h ago`;
  }
  const rem = -diffSec;
  if (rem < 60) return `in ${rem}s`;
  return `in ${Math.floor(rem / 60)}m`;
}

export function RosterTab({
  workers,
  departments,
  user,
  browserSeat,
  onSeatJoined,
  onLeaveSeat,
  onGoToRelay,
  onRefreshState,
  onNotify
}: RosterTabProps) {
  const [search, setSearch] = useState('');
  const [deptFilter, setDeptFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<WorkerStatus | 'all'>('all');
  const [tierFilter, setTierFilter] = useState<CapabilityTier | 'all'>('all');
  const [roleFilter, setRoleFilter] = useState<WorkerRole | 'all'>('all');
  const [viewMode, setViewMode] = useState<'table' | 'cards'>('table');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showJoinModal, setShowJoinModal] = useState(false);

  const deptNames = useMemo(() => {
    const set = new Set<string>();
    for (const d of departments) set.add(d.name);
    for (const w of workers) set.add(w.department);
    return ['all', ...Array.from(set).sort()];
  }, [departments, workers]);

  const counts = useMemo(() => {
    const summary = {
      total: workers.length,
      idle: 0,
      busy: 0,
      cooldown: 0,
      quarantined: 0,
      offline: 0
    };
    for (const w of workers) {
      summary[w.status] += 1;
    }
    return summary;
  }, [workers]);

  const filteredWorkers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return workers
      .filter((w) => {
        if (deptFilter !== 'all' && w.department !== deptFilter) return false;
        if (statusFilter !== 'all' && w.status !== statusFilter) return false;
        if (tierFilter !== 'all' && w.tier !== tierFilter) return false;
        if (roleFilter !== 'all' && !w.roles.includes(roleFilter)) return false;
        if (!q) return true;
        return (
          w.name.toLowerCase().includes(q) ||
          w.deviceId.toLowerCase().includes(q) ||
          w.ownerLabel.toLowerCase().includes(q) ||
          (w.ownerEmail ?? '').toLowerCase().includes(q) ||
          w.provider.toLowerCase().includes(q) ||
          w.model.toLowerCase().includes(q) ||
          w.department.toLowerCase().includes(q) ||
          w.id.toLowerCase().includes(q)
        );
      })
      .slice()
      .sort((a, b) => {
        if (a.status === 'quarantined' && b.status !== 'quarantined') return -1;
        if (b.status === 'quarantined' && a.status !== 'quarantined') return 1;
        if (a.department !== b.department) return a.department.localeCompare(b.department);
        return a.name.localeCompare(b.name);
      });
  }, [workers, search, deptFilter, statusFilter, tierFilter, roleFilter]);

  const handleUnquarantine = async (w: WorkerProfile) => {
    setBusyId(w.id);
    try {
      await unquarantineWorker(w.id);
      await onRefreshState();
      onNotify('info', `Unquarantined worker ${w.name}`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Unquarantine failed');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="tab-stack">
      <div className="seat-bar">
        {browserSeat ? (
          <>
            <div className="seat-bar-info">
              <span className={`status-dot dot-${browserSeat.status}`} />
              <strong>Active Browser Seat: {browserSeat.name}</strong>
              <span className="badge badge-neutral">{browserSeat.department}</span>
              <span className={`badge tier-badge-${browserSeat.tier}`}>{browserSeat.tier}</span>
              <span className={`badge worker-badge-${browserSeat.status}`}>{browserSeat.status}</span>
            </div>
            <div className="seat-bar-actions">
              <button type="button" className="btn btn-primary btn-xs" onClick={onGoToRelay}>
                Open Web-Relay Inbox
              </button>
              <button type="button" className="btn btn-ghost btn-xs" onClick={onLeaveSeat}>
                Leave Seat
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="seat-bar-info">
              <strong>Browser Employee Seat</strong>
              <span className="muted-note">
                {user
                  ? `Signed in as ${user.name} — join the Swarm directly from your browser without installing a CLI worker.`
                  : 'Sign in with Google or Local Dev Sign-In in the header to join as a browser employee.'}
              </span>
            </div>
            <div className="seat-bar-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!user}
                title={user ? 'Register a live web-relay browser seat' : 'Sign in first'}
                onClick={() => setShowJoinModal(true)}
              >
                + Join as Employee
              </button>
            </div>
          </>
        )}
      </div>

      {showJoinModal && user && (
        <JoinSeatModal
          user={user}
          departments={departments}
          onClose={() => setShowJoinModal(false)}
          onJoined={onSeatJoined}
          onNotify={onNotify}
        />
      )}

      <div className="roster-summary-bar">
        <div className="stat-card">
          <span className="stat-label">Total Roster</span>
          <strong className="stat-val">{counts.total}</strong>
        </div>
        <div className="stat-card stat-idle">
          <span className="stat-label">Idle</span>
          <strong className="stat-val">{counts.idle}</strong>
        </div>
        <div className="stat-card stat-busy">
          <span className="stat-label">Busy</span>
          <strong className="stat-val">{counts.busy}</strong>
        </div>
        <div className="stat-card stat-cooldown">
          <span className="stat-label">Cooldown</span>
          <strong className="stat-val">{counts.cooldown}</strong>
        </div>
        <div className="stat-card stat-quarantined">
          <span className="stat-label">Quarantined</span>
          <strong className="stat-val">{counts.quarantined}</strong>
        </div>
        <div className="stat-card stat-offline">
          <span className="stat-label">Offline</span>
          <strong className="stat-val">{counts.offline}</strong>
        </div>
      </div>

      <section className="panel">
        <div className="roster-controls">
          <input
            type="search"
            className="input roster-search"
            placeholder="Search by worker name, device, owner, provider, model…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            className="input input-sm"
            aria-label="Filter by department"
            value={deptFilter}
            onChange={(e) => setDeptFilter(e.target.value)}
          >
            {deptNames.map((d) => (
              <option key={d} value={d}>
                Dept: {d}
              </option>
            ))}
          </select>
          <select
            className="input input-sm"
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as WorkerStatus | 'all')}
          >
            {WORKER_STATUSES.map((s) => (
              <option key={s} value={s}>
                Status: {s}
              </option>
            ))}
          </select>
          <select
            className="input input-sm"
            aria-label="Filter by tier"
            value={tierFilter}
            onChange={(e) => setTierFilter(e.target.value as CapabilityTier | 'all')}
          >
            {WORKER_TIERS.map((t) => (
              <option key={t} value={t}>
                Tier: {t}
              </option>
            ))}
          </select>
          <select
            className="input input-sm"
            aria-label="Filter by role"
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value as WorkerRole | 'all')}
          >
            {WORKER_ROLES.map((r) => (
              <option key={r} value={r}>
                Role: {r}
              </option>
            ))}
          </select>
          <div className="segmented-control">
            <button
              type="button"
              className={`seg-btn ${viewMode === 'table' ? 'seg-active' : ''}`}
              onClick={() => setViewMode('table')}
            >
              Table
            </button>
            <button
              type="button"
              className={`seg-btn ${viewMode === 'cards' ? 'seg-active' : ''}`}
              onClick={() => setViewMode('cards')}
            >
              Cards
            </button>
          </div>
        </div>

        <div className="roster-count-line">
          Showing <strong>{filteredWorkers.length}</strong> of {workers.length} workers
        </div>

        {filteredWorkers.length === 0 ? (
          <div className="empty-state">No workers match your filters.</div>
        ) : viewMode === 'table' ? (
          <div className="table-scroll">
            <table className="roster-table">
              <thead>
                <tr>
                  <th>Status</th>
                  <th>Worker</th>
                  <th>Department</th>
                  <th>Roles</th>
                  <th>Tier</th>
                  <th>Provider / Model</th>
                  <th>Owner / Device</th>
                  <th>Pass / Fail</th>
                  <th>Task / Cooldown</th>
                  <th>Heartbeat</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {filteredWorkers.map((w) => (
                  <tr key={w.id} className={w.status === 'quarantined' ? 'row-quarantined' : ''}>
                    <td>
                      <span className={`badge worker-badge-${w.status}`}>
                        <span className={`status-dot dot-${w.status}`} />
                        {w.status}
                      </span>
                    </td>
                    <td>
                      <strong>{w.name}</strong>
                    </td>
                    <td>
                      <span className="badge badge-neutral">{w.department}</span>
                    </td>
                    <td>
                      <div className="role-list">
                        {w.roles.map((r) => (
                          <span key={r} className="role-tag">
                            {r}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td>
                      <span className={`badge tier-badge-${w.tier}`}>{w.tier}</span>
                    </td>
                    <td>
                      <span className="mono-small">
                        {w.provider}/{w.model}
                      </span>
                    </td>
                    <td>
                      <span className="muted-note">
                        {w.ownerLabel} · {w.deviceId}
                      </span>
                    </td>
                    <td>
                      <span className="pass-count">{w.passCount}✓</span>{' '}
                      <span className={w.failCount > 0 ? 'fail-count' : 'muted-note'}>
                        {w.failCount}✗
                      </span>
                      {w.consecutiveFailures > 0 && (
                        <span className="consec-fail" title="Consecutive failures">
                          ({w.consecutiveFailures})
                        </span>
                      )}
                    </td>
                    <td>
                      {w.activeTaskId ? (
                        <code className="mono-chip">{w.activeTaskId.slice(0, 12)}</code>
                      ) : w.status === 'cooldown' && w.cooldownUntil ? (
                        <span className="cooldown-chip">
                          until {new Date(w.cooldownUntil).toLocaleTimeString()}
                        </span>
                      ) : (
                        <span className="muted-note">—</span>
                      )}
                    </td>
                    <td className="muted-note">{formatRelativeTime(w.lastHeartbeatAt)}</td>
                    <td>
                      {w.status === 'quarantined' ? (
                        <button
                          type="button"
                          className="btn btn-primary btn-xs"
                          disabled={busyId === w.id}
                          onClick={() => handleUnquarantine(w)}
                        >
                          {busyId === w.id ? '…' : 'Unquarantine'}
                        </button>
                      ) : (
                        <span className="muted-note">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="roster-card-grid">
            {filteredWorkers.map((w) => (
              <div
                key={w.id}
                className={`roster-card ${w.status === 'quarantined' ? 'row-quarantined' : ''}`}
              >
                <div className="roster-card-top">
                  <strong>{w.name}</strong>
                  <span className={`badge worker-badge-${w.status}`}>{w.status}</span>
                </div>
                <div className="roster-card-badges">
                  <span className="badge badge-neutral">{w.department}</span>
                  <span className={`badge tier-badge-${w.tier}`}>{w.tier}</span>
                  {w.roles.map((r) => (
                    <span key={r} className="role-tag">
                      {r}
                    </span>
                  ))}
                </div>
                <div className="roster-card-meta">
                  <div>
                    {w.provider}/{w.model}
                  </div>
                  <div>
                    {w.ownerLabel} · {w.deviceId}
                  </div>
                  <div>
                    <span className="pass-count">{w.passCount}✓</span>{' '}
                    <span className={w.failCount > 0 ? 'fail-count' : 'muted-note'}>
                      {w.failCount}✗
                    </span>{' '}
                    · {formatRelativeTime(w.lastHeartbeatAt)}
                  </div>
                </div>
                {w.status === 'quarantined' && (
                  <button
                    type="button"
                    className="btn btn-primary btn-xs"
                    disabled={busyId === w.id}
                    onClick={() => handleUnquarantine(w)}
                  >
                    Unquarantine
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
