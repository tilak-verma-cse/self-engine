import { useCallback, useEffect, useState } from 'react';
import {
  fetchRelayPending,
  submitRelayResponse,
  type RelayPendingItem
} from '../api';

interface WebRelayTabProps {
  taskEventTick: number;
  onNotify: (kind: 'info' | 'error', text: string) => void;
}

export function WebRelayTab({ taskEventTick, onNotify }: WebRelayTabProps) {
  const [items, setItems] = useState<RelayPendingItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [responses, setResponses] = useState<Record<string, string>>({});
  const [copiedTaskId, setCopiedTaskId] = useState<string | null>(null);
  const [submittingId, setSubmittingId] = useState<string | null>(null);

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
      await loadPending();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to submit relay response');
    } finally {
      setSubmittingId(null);
    }
  };

  return (
    <div className="tab-stack">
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
