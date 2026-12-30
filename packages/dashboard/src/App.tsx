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

  // Lifted calm first-try workspace state (collapsed by default)
  const [leftSidebarOpen, setLeftSidebarOpen] = useState(false);
  const [rightStageOpen, setRightStageOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);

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

  const handleToggleLeftSidebar = useCallback(() => {
    setLeftSidebarOpen((v) => !v);
  }, []);

  const handleToggleRightStage = useCallback(() => {
    setRightStageOpen((v) => !v);
  }, []);

  const handleOpenRightStage = useCallback(() => {
    setRightStageOpen(true);
  }, []);

  return (
    <div className="app-shell">
      <header className="mc-topbar" aria-label="Mission Control top bar">
        <div className="mc-topbar-left">
          <div className="mc-logo-mark" aria-hidden="true">SE</div>
          <span className="mc-topbar-title">Self Engine</span>
          <button
            type="button"
            className="mc-icon-btn"
            aria-expanded={leftSidebarOpen}
            onClick={handleToggleLeftSidebar}
          >
            Pool
          </button>
        </div>

        <div className="mc-topbar-right">
          <span
            className="mc-pill"
            title={hubStatus === 'connected' ? 'Hub Synced' : 'Local Mode'}
          >
            <span className="mc-dot mc-dot-ready" />
            One Mind
          </span>
          <button
            type="button"
            className="mc-kbd-trigger"
            onClick={() => setCommandPaletteOpen(true)}
            aria-label="Open Command Palette"
          >
            ⌘K
          </button>
          <button
            type="button"
            className="mc-icon-btn"
            aria-expanded={rightStageOpen}
            onClick={handleToggleRightStage}
          >
            Stage
          </button>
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
          leftSidebarOpen={leftSidebarOpen}
          rightStageOpen={rightStageOpen}
          commandPaletteOpen={commandPaletteOpen}
          onToggleLeftSidebar={handleToggleLeftSidebar}
          onToggleRightStage={handleToggleRightStage}
          onOpenRightStage={handleOpenRightStage}
          onSetCommandPaletteOpen={setCommandPaletteOpen}
        />
      </main>
    </div>
  );
}

export default App;
