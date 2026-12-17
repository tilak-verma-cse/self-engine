import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BoardMessage,
  BrainDoc,
  DashboardEventMsg,
  Department,
  GovernanceMode,
  ProjectConfig,
  TaskRecord,
  WorkerProfile
} from '@self-engine/protocol';
import {
  ApiError,
  captureOAuthTokenFromUrl,
  connectDashboardWs,
  fetchAuthMe,
  fetchState,
  getSupabaseClient,
  isSupabaseConfigured,
  setGovernance,
  setStoredToken,
  type AuthUser,
  type WsConnectionStatus
} from './api';
import { Header } from './components/Header';
import { OrgMissionsTab } from './components/OrgMissionsTab';
import { BoardTab } from './components/BoardTab';
import { RosterTab } from './components/RosterTab';
import { BrainFilesTab } from './components/BrainFilesTab';
import { WebRelayTab } from './components/WebRelayTab';

type TabKey = 'org' | 'board' | 'roster' | 'brain' | 'relay';

interface ToastMessage {
  id: number;
  kind: 'info' | 'error';
  text: string;
}

const MAX_BOARD_MESSAGES = 500;

function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx === -1) return [...list, item];
  const next = list.slice();
  next[idx] = item;
  return next;
}

export function App() {
  const [activeTab, setActiveTab] = useState<TabKey>('org');
  const [wsStatus, setWsStatus] = useState<WsConnectionStatus>('connecting');
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authRequired, setAuthRequired] = useState(false);

  const [project, setProject] = useState<ProjectConfig | null>(null);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [workers, setWorkers] = useState<WorkerProfile[]>([]);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [messages, setMessages] = useState<BoardMessage[]>([]);
  const [brainKeys, setBrainKeys] = useState<string[]>([]);
  const [brainDocsMap, setBrainDocsMap] = useState<Record<string, BrainDoc>>({});
  const [taskEventTick, setTaskEventTick] = useState(0);
  const [toast, setToast] = useState<ToastMessage | null>(null);

  const notify = useCallback((kind: 'info' | 'error', text: string) => {
    const id = Date.now();
    setToast({ id, kind, text });
    window.setTimeout(() => {
      setToast((curr) => (curr?.id === id ? null : curr));
    }, 5000);
  }, []);

  const refreshState = useCallback(async (opts?: { silent?: boolean }) => {
    try {
      const state = await fetchState();
      setProject(state.project);
      setDepartments(state.departments);
      setWorkers(state.workers);
      setTasks(state.tasks);
      setMessages(state.messages.slice(-MAX_BOARD_MESSAGES));
      setBrainKeys(state.brainKeys);
      setAuthRequired(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setAuthRequired(true);
        return;
      }
      if (!opts?.silent) {
        notify('error', err instanceof Error ? err.message : 'Failed to fetch hub state');
      }
    }
  }, [notify]);

  // Bootstrap auth (URL OAuth token, Supabase session, Hub /api/auth/me)
  useEffect(() => {
    captureOAuthTokenFromUrl();

    const supabase = getSupabaseClient();
    let unsubSupabase: (() => void) | null = null;

    if (supabase && isSupabaseConfigured) {
      supabase.auth.getSession().then(({ data }) => {
        const session = data.session;
        if (session?.access_token) {
          setStoredToken(session.access_token);
          setUser({
            id: session.user.id,
            name:
              (session.user.user_metadata?.full_name as string | undefined) ||
              session.user.email ||
              'User',
            email: session.user.email ?? null,
            provider: 'supabase'
          });
        }
      });

      const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
        if (session?.access_token) {
          setStoredToken(session.access_token);
          setUser({
            id: session.user.id,
            name:
              (session.user.user_metadata?.full_name as string | undefined) ||
              session.user.email ||
              'User',
            email: session.user.email ?? null,
            provider: 'supabase'
          });
          refreshState();
        }
      });
      unsubSupabase = () => sub.subscription.unsubscribe();
    }

    fetchAuthMe()
      .then((me) => {
        if (me.authenticated && me.user) {
          setUser(me.user);
        }
      })
      .catch(() => undefined);

    refreshState();

    return () => {
      unsubSupabase?.();
    };
  }, [refreshState]);

  // Live Dashboard WebSocket subscription
  useEffect(() => {
    const disconnect = connectDashboardWs({
      onStatus: setWsStatus,
      onEvent: (ev: DashboardEventMsg) => {
        switch (ev.type) {
          case 'snapshot':
            setProject(ev.project);
            setWorkers(ev.workers);
            setTasks(ev.tasks);
            setMessages(ev.messages.slice(-MAX_BOARD_MESSAGES));
            setAuthRequired(false);
            break;
          case 'worker:updated':
            setWorkers((prev) => upsertById(prev, ev.worker));
            break;
          case 'task:updated':
            setTasks((prev) => upsertById(prev, ev.task));
            setTaskEventTick((t) => t + 1);
            break;
          case 'board:message':
            setMessages((prev) => upsertById(prev, ev.message).slice(-MAX_BOARD_MESSAGES));
            break;
          case 'brain:updated':
            setBrainDocsMap((prev) => ({ ...prev, [ev.doc.key]: ev.doc }));
            setBrainKeys((prev) =>
              prev.includes(ev.doc.key) ? prev : [...prev, ev.doc.key].sort()
            );
            break;
          case 'project:updated':
            setProject(ev.project);
            break;
        }
      }
    });
    return disconnect;
  }, [user]);

  // Fallback to HTTP polling every 5s when WebSocket is unavailable (e.g. serverless)
  useEffect(() => {
    if (wsStatus === 'connected') return;
    const timer = window.setInterval(() => {
      void refreshState({ silent: true });
    }, 5000);
    return () => {
      window.clearInterval(timer);
    };
  }, [wsStatus, refreshState]);

  const handleGovernanceChange = async (mode: GovernanceMode) => {
    try {
      const res = await setGovernance({ mode });
      setProject(res.project);
      notify('info', `Governance switched to "${res.project.governanceMode}"`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to update governance');
    }
  };

  const handleAuthChanged = (nextUser: AuthUser | null) => {
    setUser(nextUser);
    refreshState();
  };

  const handleBrainDocLoaded = useCallback((doc: BrainDoc) => {
    setBrainDocsMap((prev) => ({ ...prev, [doc.key]: doc }));
    setBrainKeys((prev) => (prev.includes(doc.key) ? prev : [...prev, doc.key].sort()));
  }, []);

  const headerStats = useMemo(() => {
    const onlineWorkers = workers.filter((w) => w.status !== 'offline').length;
    const activeMissions = tasks.filter(
      (t) =>
        t.kind === 'mission' &&
        t.status !== 'verified' &&
        t.status !== 'cancelled'
    ).length;
    const pendingApprovals = tasks.filter((t) => t.status === 'pending_approval').length;
    const escalations =
      tasks.filter((t) => t.status === 'escalated').length +
      workers.filter((w) => w.status === 'quarantined').length;
    return {
      onlineWorkers,
      totalWorkers: workers.length,
      activeMissions,
      pendingApprovals,
      escalations
    };
  }, [workers, tasks]);

  const authorName = user?.name || 'cto';

  return (
    <div className="app-shell">
      <Header
        project={project}
        wsStatus={wsStatus}
        user={user}
        stats={headerStats}
        onGovernanceChange={handleGovernanceChange}
        onAuthChanged={handleAuthChanged}
        onNotify={notify}
      />

      {toast && (
        <div className={`toast toast-${toast.kind}`} role="status">
          <span>{toast.text}</span>
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={() => setToast(null)}
          >
            ✕
          </button>
        </div>
      )}

      <nav className="tab-nav" aria-label="Dashboard sections">
        <button
          type="button"
          className={`tab-btn ${activeTab === 'org' ? 'tab-active' : ''}`}
          onClick={() => setActiveTab('org')}
        >
          <span>Org &amp; Missions</span>
          {(headerStats.escalations > 0 || headerStats.pendingApprovals > 0) && (
            <span
              className={`tab-badge ${
                headerStats.escalations > 0 ? 'badge-danger' : 'badge-warn'
              }`}
            >
              {headerStats.escalations + headerStats.pendingApprovals}
            </span>
          )}
        </button>

        <button
          type="button"
          className={`tab-btn ${activeTab === 'board' ? 'tab-active' : ''}`}
          onClick={() => setActiveTab('board')}
        >
          <span>Board</span>
          <span className="tab-badge badge-neutral">{messages.length}</span>
        </button>

        <button
          type="button"
          className={`tab-btn ${activeTab === 'roster' ? 'tab-active' : ''}`}
          onClick={() => setActiveTab('roster')}
        >
          <span>100+ Roster</span>
          <span className="tab-badge badge-neutral">{workers.length}</span>
        </button>

        <button
          type="button"
          className={`tab-btn ${activeTab === 'brain' ? 'tab-active' : ''}`}
          onClick={() => setActiveTab('brain')}
        >
          <span>Shared Brain &amp; Files</span>
          <span className="tab-badge badge-neutral">{brainKeys.length}</span>
        </button>

        <button
          type="button"
          className={`tab-btn ${activeTab === 'relay' ? 'tab-active' : ''}`}
          onClick={() => setActiveTab('relay')}
        >
          <span>Web-Relay Inbox</span>
        </button>
      </nav>

      <main className="main-content">
        {authRequired ? (
          <div className="panel auth-gate-panel">
            <h2>Authentication Required</h2>
            <p className="muted-note">
              This Hub requires a valid session token. Use <strong>Sign in with Google</strong> or{' '}
              <strong>Local Dev Sign-In</strong> in the header above to connect.
            </p>
          </div>
        ) : (
          <>
            {activeTab === 'org' && (
              <OrgMissionsTab
                project={project}
                departments={departments}
                workers={workers}
                tasks={tasks}
                brainKeys={brainKeys}
                onRefreshState={refreshState}
                onNotify={notify}
              />
            )}
            {activeTab === 'board' && (
              <BoardTab
                messages={messages}
                departments={departments}
                authorName={authorName}
                onMessagePosted={(msg) =>
                  setMessages((prev) => upsertById(prev, msg).slice(-MAX_BOARD_MESSAGES))
                }
                onNotify={notify}
              />
            )}
            {activeTab === 'roster' && (
              <RosterTab
                workers={workers}
                departments={departments}
                onRefreshState={refreshState}
                onNotify={notify}
              />
            )}
            {activeTab === 'brain' && (
              <BrainFilesTab
                brainKeys={brainKeys}
                brainDocsMap={brainDocsMap}
                tasks={tasks}
                messages={messages}
                authorName={authorName}
                onBrainDocLoaded={handleBrainDocLoaded}
                onNotify={notify}
              />
            )}
            {activeTab === 'relay' && (
              <WebRelayTab taskEventTick={taskEventTick} onNotify={notify} />
            )}
          </>
        )}
      </main>
    </div>
  );
}

export default App;
