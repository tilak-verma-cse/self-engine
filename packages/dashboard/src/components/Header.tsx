import { useState } from 'react';
import type { GovernanceMode, ProjectConfig } from '@self-engine/protocol';
import {
  devLogin,
  getGoogleAuthUrl,
  getHubUrl,
  getStoredToken,
  getSupabaseClient,
  isSupabaseConfigured,
  setHubUrl,
  setStoredToken,
  type AuthUser,
  type WsConnectionStatus
} from '../api';
import {
  clearCognitoSession,
  isCognitoConfigured,
  startCognitoGoogleSignIn
} from '../lib/amplify-auth';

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
  onHubUrlChanged: () => void;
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
  onHubUrlChanged,
  onNotify
}: HeaderProps) {
  const [updatingGov, setUpdatingGov] = useState(false);
  const [showDevLogin, setShowDevLogin] = useState(false);
  const [devName, setDevName] = useState('Local CEO');
  const [devEmail, setDevEmail] = useState('ceo@localhost');
  const [authBusy, setAuthBusy] = useState(false);

  const [showHubModal, setShowHubModal] = useState(false);
  const [hubInput, setHubInput] = useState(() => getHubUrl());
  const [copiedKey, setCopiedKey] = useState<'mcp' | 'worker' | null>(null);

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
      if (isCognitoConfigured()) {
        await startCognitoGoogleSignIn(window.location.origin);
        return;
      }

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
    clearCognitoSession();
    const supabase = getSupabaseClient();
    if (supabase) {
      await supabase.auth.signOut().catch(() => undefined);
    }
    onAuthChanged(null);
    onNotify('info', 'Signed out');
  };

  const activeHubUrl = getHubUrl();
  const effectiveHubUrl = activeHubUrl || window.location.origin;
  const storedToken = getStoredToken();

  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        'self-engine': {
          command: 'npx',
          args: ['-y', '@self-engine/mcp-server'],
          env: {
            SELF_ENGINE_HUB_URL: effectiveHubUrl,
            SELF_ENGINE_TOKEN: storedToken || '<YOUR_HUB_TOKEN>'
          }
        }
      }
    },
    null,
    2
  );

  const workerJoinCmd = `self-engine-worker join --hub ${effectiveHubUrl} --name my-worker --dept engineering --role engineer --provider claude --transport auto${
    storedToken ? ` --token ${storedToken}` : ''
  }`;

  const handleApplyHubUrl = (e: React.FormEvent) => {
    e.preventDefault();
    const saved = setHubUrl(hubInput);
    setHubInput(saved);
    onHubUrlChanged();
    onNotify('info', saved ? `Connected to Hub: ${saved}` : 'Switched to Cloud Hub (same origin)');
  };

  const handleResetHubUrl = () => {
    setHubUrl(null);
    setHubInput('');
    onHubUrlChanged();
    onNotify('info', 'Reset to Cloud Hub (same origin)');
  };

  const handleCopySnippet = async (kind: 'mcp' | 'worker', text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(kind);
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === kind ? null : curr));
      }, 1800);
    } catch {
      onNotify('error', 'Clipboard write failed — copy manually.');
    }
  };

  const statusLabel =
    wsStatus === 'ws'
      ? 'Live · WS'
      : wsStatus === 'http'
        ? 'Live · HTTP'
        : wsStatus === 'connecting'
          ? 'Connecting…'
          : 'Offline';

  const statusTitle =
    wsStatus === 'ws'
      ? 'Connected via live WebSocket'
      : wsStatus === 'http'
        ? 'Connected via healthy HTTPS polling (serverless mode)'
        : wsStatus === 'connecting'
          ? 'Connecting to Hub…'
          : 'Hub unreachable (HTTP state fetch failed)';

  return (
    <header className="top-header">
      <div className="header-left">
        <div className="brand-block">
          <div className="brand-logo" aria-hidden="true">SE</div>
          <div>
            <div className="brand-title">
              Self Engine <span className="version-tag">v1.0.0</span>
            </div>
            <div className="brand-subtitle">
              {project ? project.name : 'Connecting to Hub…'}
            </div>
          </div>
        </div>

        <div className={`ws-pill ws-${wsStatus}`} title={statusTitle}>
          <span className="ws-dot" />
          <span>{statusLabel}</span>
        </div>

        <button
          type="button"
          className="btn btn-secondary btn-xs"
          onClick={() => {
            setHubInput(getHubUrl());
            setShowHubModal(true);
          }}
        >
          {activeHubUrl ? 'Hub: Custom' : 'Connect Hub / MCP'}
        </button>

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

      {showHubModal && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="hub-modal-title">
          <div className="modal-dialog modal-lg">
            <div className="modal-header">
              <div>
                <h3 id="hub-modal-title">Connect Hub / MCP &amp; Remote Workers</h3>
                <p className="muted-note">
                  Point this dashboard at a local Hub (e.g. <code>http://localhost:4777</code>) or
                  use the Cloud Hub, and copy ready-to-paste MCP / Worker CLI configs.
                </p>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={() => setShowHubModal(false)}
                aria-label="Close"
              >
                ✕
              </button>
            </div>

            <div className="modal-body">
              <form onSubmit={handleApplyHubUrl} className="hub-url-form">
                <label className="field">
                  <span>Hub Base URL (leave empty for Cloud Hub / same origin)</span>
                  <div className="hub-url-row">
                    <input
                      type="url"
                      className="input"
                      placeholder="https://your-hub.vercel.app or http://localhost:4777"
                      value={hubInput}
                      onChange={(e) => setHubInput(e.target.value)}
                    />
                    <button type="submit" className="btn btn-primary btn-sm">
                      Apply URL
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={handleResetHubUrl}
                    >
                      Reset to Cloud Hub
                    </button>
                  </div>
                </label>
                <div className="muted-note">
                  Active Hub: <code>{effectiveHubUrl}</code>
                </div>
              </form>

              <div className="snippet-section">
                <div className="snippet-header">
                  <span className="meta-label">Antigravity MCP Config (mcp_config.json)</span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    onClick={() => handleCopySnippet('mcp', mcpSnippet)}
                  >
                    {copiedKey === 'mcp' ? 'Copied!' : 'Copy JSON'}
                  </button>
                </div>
                <pre className="code-block snippet-pre">{mcpSnippet}</pre>
              </div>

              <div className="snippet-section">
                <div className="snippet-header">
                  <span className="meta-label">Join Remote CLI Worker (--transport auto)</span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    onClick={() => handleCopySnippet('worker', workerJoinCmd)}
                  >
                    {copiedKey === 'worker' ? 'Copied!' : 'Copy Command'}
                  </button>
                </div>
                <pre className="code-block snippet-pre">{workerJoinCmd}</pre>
              </div>
            </div>

            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setShowHubModal(false)}
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </header>
  );
}
