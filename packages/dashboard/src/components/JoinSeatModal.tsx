import { useMemo, useState } from 'react';
import type {
  CapabilityTier,
  Department,
  WorkerProfile,
  WorkerRole
} from '@self-engine/protocol';
import { registerWorker, type AuthUser } from '../api';

interface JoinSeatModalProps {
  user: AuthUser;
  departments: Department[];
  onClose: () => void;
  onJoined: (worker: WorkerProfile) => Promise<void> | void;
  onNotify: (kind: 'info' | 'error', text: string) => void;
}

const SEAT_ROLES: WorkerRole[] = [
  'engineer',
  'architect',
  'manager',
  'qa',
  'reviewer',
  'researcher'
];

const SEAT_TIERS: Array<{ value: CapabilityTier; label: string }> = [
  { value: 'frontier', label: 'Frontier (Claude Opus / GPT-5 / Gemini Pro)' },
  { value: 'standard', label: 'Standard (Sonnet / 4o / Flash)' },
  { value: 'light', label: 'Light (Haiku / Mini / Fast)' }
];

function slugifyName(raw: string): string {
  const base = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base ? `${base}-browser` : 'browser-seat';
}

export function JoinSeatModal({
  user,
  departments,
  onClose,
  onJoined,
  onNotify
}: JoinSeatModalProps) {
  const deptOptions = useMemo(() => {
    const names = departments.map((d) => d.name);
    if (names.length === 0) return ['engineering'];
    return names;
  }, [departments]);

  const [seatName, setSeatName] = useState(() => slugifyName(user.name));
  const [department, setDepartment] = useState(() =>
    deptOptions.includes('engineering') ? 'engineering' : deptOptions[0]
  );
  const [roles, setRoles] = useState<WorkerRole[]>(['engineer']);
  const [tier, setTier] = useState<CapabilityTier>('frontier');
  const [submitting, setSubmitting] = useState(false);

  const toggleRole = (role: WorkerRole) => {
    setRoles((prev) => {
      if (prev.includes(role)) {
        return prev.length > 1 ? prev.filter((r) => r !== role) : prev;
      }
      return [...prev, role];
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = seatName.trim();
    if (!trimmedName) {
      onNotify('error', 'Please enter a seat name.');
      return;
    }
    if (roles.length === 0) {
      onNotify('error', 'Select at least one role.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await registerWorker({
        name: trimmedName,
        deviceId: 'browser',
        ownerLabel: user.name,
        ownerEmail: user.email ?? null,
        avatarUrl: user.avatarUrl ?? null,
        department,
        roles,
        tier,
        provider: 'web-relay',
        model: 'browser-seat'
      });
      await onJoined(res.worker);
      onNotify('info', `Joined Swarm as browser employee "${res.worker.name}"`);
      onClose();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to join as browser employee');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="join-seat-title">
      <div className="modal-dialog">
        <div className="modal-header">
          <div>
            <h3 id="join-seat-title">Join as Employee (Browser Seat)</h3>
            <p className="muted-note">
              Register a live <code>web-relay</code> seat to claim tasks directly from your browser.
            </p>
          </div>
          <button type="button" className="btn btn-ghost btn-xs" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        <form onSubmit={handleSubmit} className="modal-body">
          <div className="seat-owner-preview">
            {user.avatarUrl ? (
              <img src={user.avatarUrl} alt={user.name} className="seat-avatar-img" />
            ) : (
              <span className="user-avatar">{user.name.slice(0, 1).toUpperCase()}</span>
            )}
            <div className="user-meta">
              <span className="user-name">{user.name}</span>
              {user.email && <span className="user-email">{user.email}</span>}
            </div>
            <span className="badge badge-info">web-relay</span>
          </div>

          <label className="field">
            <span>Seat Name</span>
            <input
              type="text"
              className="input"
              value={seatName}
              onChange={(e) => setSeatName(e.target.value)}
              placeholder="e.g. alice-browser"
              required
            />
          </label>

          <div className="seat-form-grid">
            <label className="field">
              <span>Department</span>
              <select
                className="input"
                value={department}
                onChange={(e) => setDepartment(e.target.value)}
              >
                {deptOptions.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </label>

            <label className="field">
              <span>Capability Tier</span>
              <select
                className="input"
                value={tier}
                onChange={(e) => setTier(e.target.value as CapabilityTier)}
              >
                {SEAT_TIERS.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="field">
            <span>Roles</span>
            <div className="role-chip-row">
              {SEAT_ROLES.map((role) => {
                const active = roles.includes(role);
                return (
                  <button
                    key={role}
                    type="button"
                    className={`role-chip-toggle ${active ? 'role-chip-active' : ''}`}
                    onClick={() => toggleRole(role)}
                  >
                    {role}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="modal-footer">
            <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={submitting}>
              {submitting ? 'Registering Seat…' : 'Join Swarm Seat'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
