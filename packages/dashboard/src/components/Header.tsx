import { useState } from 'react';
import type { GovernanceMode, ProjectConfig } from '@self-engine/protocol';
import {
  devLogin,
  getGoogleAuthUrl,
  getSupabaseClient,
  isSupabaseConfigured,
  setStoredToken,
  type AuthUser,
  type WsConnectionStatus
} from '../api';

interface HeaderProps {
  project: ProjectConfig | null;
  wsStatus: WsConnectionStatus;
  user: AuthUser | null;
  stats: {
    onlineWorkers: number;
    totalWorkers: number;
    activeMissions: number;
    pendingApprovals: number;
    escalations: number;
  };
  onGovernanceChange: (mode: GovernanceMode) => Promise<void>;
  onAuthChanged: (user: AuthUser | null) => void;
  onNotify: (kind: 'info' | 'error', text: string) => void;
}

const GOVERNANCE_MODES: Array<{ mode: GovernanceMode; label: string; desc: string }> = [
  {
    mode: 'autonomous',
    label: 'Autonomous',
    desc: 'Auto-verify deliverables & auto-dispatch plans'
  },
  {
    mode: 'supervised',
    label: 'Supervised',
    desc: 'Missions run; subtask plans & patches await CTO approval'
  },
  {
    mode: 'gatekeeper',
    label: 'Gatekeeper',
    desc: 'Strict approval required before every mission & subtask'
  }
];

export function Header({
  project,
  wsStatus,
  user,
  stats,
  onGovernanceChange,
  onAuthChanged,
  onNotify
}: HeaderProps) {
  const [updatingGov, setUpdatingGov] = useState(false);
  const [showDevLogin, setShowDevLogin] = useState(false);
  const [devName, setDevName] = useState('Local CEO');
  const [devEmail, setDevEmail] = useState('ceo@localhost');
  const [authBusy, setAuthBusy] = useState(false);

  const handleGovernanceClick = async (mode: GovernanceMode) => {
    if (!project || project.governanceMode === mode || updatingGov) return;
    setUpdatingGov(true);
    try {
      await onGovernanceChange(mode);
    } finally {
      setUpdatingGov(false);
    }
  };

  const handleGoogleSignIn = async () => {
    setAuthBusy(true);
    try {
      const supabase = getSupabaseClient();
      if (supabase && isSupabaseConfigured) {
        const { error } = await supabase.auth.signInWithOAuth({
          provider: 'google',
          options: { redirectTo: window.location.origin }
        });
        if (error) throw error;
        return;
      }

      const res = await getGoogleAuthUrl();
      if (res.enabled && res.url) {
        window.location.href = res.url;
        return;
      }
      onNotify(
        'info',
        'Google OAuth is not configured (set GOOGLE_CLIENT_ID/SECRET or VITE_SUPABASE_*). Use Local Dev Sign-In.'
      );
      setShowDevLogin(true);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Google sign-in failed');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleDevLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!devName.trim()) return;
    setAuthBusy(true);
    try {
      const res = await devLogin(devName.trim(), devEmail.trim() || undefined);
      onAuthChanged(res.user);
      setShowDevLogin(false);
      onNotify('info', `Signed in as ${res.user.name}`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Local dev sign-in failed');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSignOut = async () => {
    setStoredToken(null);
    const supabase = getSupabaseClient();
    if (supabase) {
      await supabase.auth.signOut().catch(() => undefined);
    }
    onAuthChanged(null);
    onNotify('info', 'Signed out');
  };

  return (
    <header className="top-header">
      <div className="header-left">
        <div className="brand-block">
          <div className="brand-logo" aria-hidden="true">SE</div>
          <div>
            <div className="brand-title">
              Self Engine <span className="version-tag">v0.1</span>
            </div>
            <div className="brand-subtitle">
              {project ? project.name : 'Connecting to Hub…'}
            </div>
          </div>
        </div>

        <div className={`ws-pill ws-${wsStatus}`} title={`WebSocket status: ${wsStatus}`}>
          <span className="ws-dot" />
          <span>WS: {wsStatus}</span>
        </div>

        <div className="header-telemetry">
          <span className="telemetry-chip">
            <strong>{stats.onlineWorkers}</strong>/{stats.totalWorkers} Workers
          </span>
          <span className="telemetry-chip">
            <strong>{stats.activeMissions}</strong> Missions
          </span>
          {stats.pendingApprovals > 0 && (
            <span className="telemetry-chip telemetry-warn">
              <strong>{stats.pendingApprovals}</strong> Pending Approval
            </span>
          )}
          {stats.escalations > 0 && (
            <span className="telemetry-chip telemetry-danger">
              <strong>{stats.escalations}</strong> Escalations
            </span>
          )}
        </div>
      </div>

      <div className="header-right">
        <div className="governance-group" role="group" aria-label="Governance Mode">
          <span className="governance-label">Governance</span>
          <div className="segmented-control">
            {GOVERNANCE_MODES.map((item) => {
              const active = project?.governanceMode === item.mode;
              return (
                <button
                  key={item.mode}
                  type="button"
                  disabled={!project || updatingGov}
                  title={item.desc}
                  className={`seg-btn ${active ? `seg-active seg-${item.mode}` : ''}`}
                  onClick={() => handleGovernanceClick(item.mode)}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="auth-controls">
          {user ? (
            <div className="user-pill">
              <span className="user-avatar">
                {user.name.slice(0, 1).toUpperCase()}
              </span>
              <div className="user-meta">
                <span className="user-name">{user.name}</span>
                {user.email && <span className="user-email">{user.email}</span>}
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={handleSignOut}
              >
                Sign out
              </button>
            </div>
          ) : (
            <div className="auth-btn-row">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={authBusy}
                onClick={handleGoogleSignIn}
              >
                Sign in with Google
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={authBusy}
                onClick={() => setShowDevLogin((v) => !v)}
              >
                Local Dev Sign-In
              </button>
            </div>
          )}
        </div>
      </div>

      {showDevLogin && !user && (
        <form className="dev-login-drawer" onSubmit={handleDevLoginSubmit}>
          <span className="meta-label">Local Dev Session</span>
          <input
            type="text"
            className="input input-sm"
            placeholder="Display name"
            value={devName}
            onChange={(e) => setDevName(e.target.value)}
            required
          />
          <input
            type="email"
            className="input input-sm"
            placeholder="Email (optional)"
            value={devEmail}
            onChange={(e) => setDevEmail(e.target.value)}
          />
          <button type="submit" className="btn btn-primary btn-sm" disabled={authBusy}>
            {authBusy ? 'Signing in…' : 'Sign In'}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setShowDevLogin(false)}
          >
            Cancel
          </button>
        </form>
      )}
    </header>
  );
}
