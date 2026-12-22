import { useCallback, useEffect, useRef, useState } from 'react';
import type { Department, WorkerProfile } from '@self-engine/protocol';
import {
  claimNextTask,
  fetchRelayPending,
  submitRelayResponse,
  type AuthUser,
  type RelayPendingItem
} from '../api';
import { JoinSeatModal } from './JoinSeatModal';

interface WebRelayTabProps {
  taskEventTick: number;
  user: AuthUser | null;
  departments: Department[];
  browserSeat: WorkerProfile | null;
  onSeatJoined: (worker: WorkerProfile) => Promise<void> | void;
  onLeaveSeat: () => void;
  onRefreshState: () => Promise<void>;
  onNotify: (kind: 'info' | 'error', text: string) => void;
}

export function WebRelayTab({
  taskEventTick,
  user,
  departments,
  browserSeat,
  onSeatJoined,
  onLeaveSeat,
  onRefreshState,
  onNotify
}: WebRelayTabProps) {
  const [items, setItems] = useState<RelayPendingItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [claiming, setClaiming] = useState(false);
  const [autoClaim, setAutoClaim] = useState(false);
  const [showJoinModal, setShowJoinModal] = useState(false);
  const [responses, setResponses] = useState<Record<string, string>>({});
  const [copiedTaskId, setCopiedTaskId] = useState<string | null>(null);
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const claimingRef = useRef(false);

  const loadPending = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchRelayPending();
      setItems(res.items);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to load web-relay queue');
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    loadPending();
  }, [loadPending, taskEventTick]);

  const handleClaimNext = useCallback(
    async (silentIfEmpty = false) => {
      if (!browserSeat || claimingRef.current) return;
      claimingRef.current = true;
      setClaiming(true);
      try {
        const res = await claimNextTask(browserSeat.id);
        if (res.task) {
          onNotify('info', `Claimed task "${res.task.title}"`);
          await Promise.all([onRefreshState(), loadPending()]);
        } else if (!silentIfEmpty) {
          onNotify('info', `No matching queued tasks available for ${browserSeat.name} right now.`);
        }
      } catch (err) {
        if (!silentIfEmpty) {
          onNotify('error', err instanceof Error ? err.message : 'Failed to claim next task');
        }
      } finally {
        claimingRef.current = false;
        setClaiming(false);
      }
    },
    [browserSeat, loadPending, onNotify, onRefreshState]
  );

  // Optional Auto-Claim loop when browser seat is idle
  useEffect(() => {
    if (!autoClaim || !browserSeat || browserSeat.status !== 'idle' || browserSeat.activeTaskId) {
      return;
    }
    void handleClaimNext(true);
    const timer = window.setInterval(() => {
      void handleClaimNext(true);
    }, 5000);
    return () => {
      window.clearInterval(timer);
    };
  }, [autoClaim, browserSeat, handleClaimNext, taskEventTick]);

  const handleCopyPrompt = async (taskId: string, prompt: string) => {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopiedTaskId(taskId);
      window.setTimeout(() => {
        setCopiedTaskId((curr) => (curr === taskId ? null : curr));
      }, 1800);
    } catch {
      onNotify('error', 'Clipboard write failed — copy manually from the prompt box.');
    }
  };

  const handleSubmit = async (item: RelayPendingItem) => {
    const rawText = (responses[item.task.id] ?? '').trim();
    if (!rawText) {
      onNotify('error', 'Paste the model response before submitting.');
      return;
    }
    setSubmittingId(item.task.id);
    try {
      await submitRelayResponse({
        taskId: item.task.id,
        workerId: item.worker.id,
        rawText
      });
      setResponses((prev) => {
        const next = { ...prev };
        delete next[item.task.id];
        return next;
      });
      onNotify('info', `Submitted web-relay response for "${item.task.title}"`);
      await Promise.all([loadPending(), onRefreshState()]);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to submit relay response');
    } finally {
      setSubmittingId(null);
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
              {browserSeat.activeTaskId && (
                <code className="mono-chip">{browserSeat.activeTaskId.slice(0, 12)}</code>
              )}
            </div>
            <div className="seat-bar-actions">
              <label className="toggle-label" title="Automatically claim matching queued tasks when idle">
                <input
                  type="checkbox"
                  checked={autoClaim}
                  onChange={(e) => setAutoClaim(e.target.checked)}
                />
                <span>Auto-Claim</span>
              </label>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={claiming || Boolean(browserSeat.activeTaskId)}
                onClick={() => void handleClaimNext(false)}
              >
                {claiming ? 'Claiming…' : 'Claim Next Matching Task'}
              </button>
              <button type="button" className="btn btn-ghost btn-xs" onClick={onLeaveSeat}>
                Leave Seat
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="seat-bar-info">
              <strong>No Active Browser Seat</strong>
              <span className="muted-note">
                {user
                  ? 'Join as a browser employee to claim and complete tasks directly in this tab.'
                  : 'Sign in in the header above to join as a browser employee.'}
              </span>
            </div>
            <div className="seat-bar-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!user}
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

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Web-Relay Inbox</h2>
            <p className="muted-note">
              Zero-API human-in-the-loop bridge for web chat workers (Claude/ChatGPT/Gemini Web).
              Copy the scoped prompt, paste the reply, and submit back to the worker.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading}
            onClick={loadPending}
          >
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>

        {items.length === 0 ? (
          <div className="empty-state">
            No pending web-relay tasks right now. Connect a worker with{' '}
            <code>--adapter web-relay</code> and assign it a task to see prompts here.
          </div>
        ) : (
          <div className="relay-list">
            {items.map((item) => {
              const isCopied = copiedTaskId === item.task.id;
              const isSubmitting = submittingId === item.task.id;
              return (
                <article key={item.task.id} className="relay-card">
                  <div className="relay-header">
                    <div>
                      <div className="relay-badges">
                        <span className="badge badge-info">{item.task.outputKind}</span>
                        <span className="badge badge-neutral">{item.task.department}</span>
                        <span className="badge badge-warn">worker: {item.worker.name}</span>
                      </div>
                      <h3>{item.task.title}</h3>
                    </div>
                    <code className="mono-chip">{item.task.id}</code>
                  </div>

                  <div className="relay-prompt-box">
                    <div className="relay-prompt-bar">
                      <span className="meta-label">Compiled Context Prompt</span>
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        onClick={() => handleCopyPrompt(item.task.id, item.compiledPrompt)}
                      >
                        {isCopied ? 'Copied!' : 'Copy Prompt'}
                      </button>
                    </div>
                    <pre className="code-block relay-prompt-pre">{item.compiledPrompt}</pre>
                  </div>

                  <div className="relay-response-box">
                    <label className="field">
                      <span>Paste AI Response</span>
                      <textarea
                        className="input textarea"
                        rows={6}
                        placeholder="Paste JSON decomposition plan, unified git diff, or markdown deliverable…"
                        value={responses[item.task.id] ?? ''}
                        onChange={(e) =>
                          setResponses((prev) => ({
                            ...prev,
                            [item.task.id]: e.target.value
                          }))
                        }
                      />
                    </label>
                    <div className="form-footer">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={isSubmitting}
                        onClick={() => handleSubmit(item)}
                      >
                        {isSubmitting ? 'Submitting…' : 'Submit Relay Response'}
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
