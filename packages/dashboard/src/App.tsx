import { useCallback, useEffect, useState } from 'react';
import type { BoardMessage, TaskRecord, WorkerProfile } from '@self-engine/protocol';
import { connectDashboardWs, fetchState } from './api';
import { MissionControlTab } from './components/MissionControlTab';
import './styles/mission-control.css';

interface ToastMessage {
  id: number;
  kind: 'info' | 'error';
  text: string;
}

export function App() {
  const [workers, setWorkers] = useState<WorkerProfile[]>([]);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [messages, setMessages] = useState<BoardMessage[]>([]);
  const [hubStatus, setHubStatus] = useState<'local' | 'connected'>('local');
  const [toast, setToast] = useState<ToastMessage | null>(null);

  const isElectron =
    typeof window !== 'undefined' && 'selfEngineDesktop' in window;

  const notify = useCallback((kind: 'info' | 'error', text: string) => {
    const id = Date.now();
    setToast({ id, kind, text });
    window.setTimeout(() => {
      setToast((curr) => (curr?.id === id ? null : curr));
    }, 3600);
  }, []);

  useEffect(() => {
    // Optionally pull live Hub workers/tasks if a local or cloud Hub is connected;
    // Mission Control works immediately with zero login wall.
    fetchState()
      .then((state) => {
        setWorkers(state.workers);
        setTasks(state.tasks);
        setMessages(state.messages.slice(-200));
        setHubStatus('connected');
      })
      .catch(() => {
        setHubStatus('local');
      });

    const disconnect = connectDashboardWs({
      onStatus: () => undefined,
      onEvent: (ev) => {
        if (ev.type === 'snapshot') {
          setWorkers(ev.workers);
          setTasks(ev.tasks);
          setMessages(ev.messages.slice(-200));
          setHubStatus('connected');
        }
      }
    });
    return disconnect;
  }, []);

  return (
    <div className="app-shell">
      <header className="mc-topbar" aria-label="Mission Control top bar">
        <div className="mc-topbar-left">
          <div className="mc-logo-clay" aria-hidden="true">SE</div>
          <div>
            <div className="mc-topbar-title">Self Engine · Mission Control</div>
            <div className="mc-topbar-sub">
              One Mind Flight Deck · Isolated Web AI Containers · Soft Clay
            </div>
          </div>
        </div>

        <div className="mc-topbar-right">
          <span className="mc-pill mc-pill-sage">
            <span className="mc-dot mc-dot-ready" style={{ width: 7, height: 7 }} />
            One Mind · Ready
          </span>
          <span className="mc-pill">
            {isElectron ? 'Electron Live Webviews' : 'Flight Deck UI'}
          </span>
          {hubStatus === 'connected' && (
            <span className="mc-pill mc-pill-sky">Hub Synced</span>
          )}
        </div>
      </header>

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

      <main className="main-content">
        <MissionControlTab
          workers={workers}
          tasks={tasks}
          messages={messages}
          onNotify={notify}
        />
      </main>
    </div>
  );
}

export default App;
