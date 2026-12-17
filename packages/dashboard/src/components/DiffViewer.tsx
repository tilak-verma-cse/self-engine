import { useEffect, useState } from 'react';
import type { Deliverable } from '@self-engine/protocol';
import { fetchBlob, type BlobFetchResult } from '../api';

interface DiffViewerProps {
  blobRef?: string | null;
  deliverable?: Deliverable | null;
  onClose?: () => void;
  title?: string;
}

function classifyDiffLine(line: string): string {
  if (line.startsWith('diff --git ') || line.startsWith('index ')) return 'diff-line diff-meta';
  if (line.startsWith('+++ ') || line.startsWith('--- ')) return 'diff-line diff-file';
  if (line.startsWith('@@')) return 'diff-line diff-hunk';
  if (line.startsWith('+')) return 'diff-line diff-add';
  if (line.startsWith('-')) return 'diff-line diff-del';
  return 'diff-line diff-ctx';
}

export function DiffBlock({ patch }: { patch: string }) {
  const lines = patch.split(/\r?\n/);
  return (
    <div className="diff-viewer" role="region" aria-label="Unified diff">
      {lines.map((line, idx) => (
        <div key={idx} className={classifyDiffLine(line)}>
          <span className="diff-gutter">{idx + 1}</span>
          <span className="diff-code">{line || ' '}</span>
        </div>
      ))}
    </div>
  );
}

export function DiffViewer({ blobRef, deliverable: initialDeliverable, onClose, title }: DiffViewerProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blob, setBlob] = useState<BlobFetchResult | null>(null);

  useEffect(() => {
    if (!blobRef) {
      setBlob(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchBlob(blobRef)
      .then((res) => {
        if (!cancelled) setBlob(res);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load blob');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [blobRef]);

  const deliverable = initialDeliverable ?? blob?.deliverable ?? null;

  return (
    <div className="deliverable-panel">
      <div className="deliverable-panel-header">
        <div className="deliverable-panel-title">
          <strong>{title ?? 'Deliverable / Blob Inspector'}</strong>
          {blobRef && <code className="mono-chip">{blobRef}</code>}
        </div>
        {onClose && (
          <button type="button" className="btn btn-ghost btn-xs" onClick={onClose}>
            Close
          </button>
        )}
      </div>

      {loading && <div className="muted-note">Loading blob payload…</div>}
      {error && <div className="alert alert-error">{error}</div>}

      {deliverable ? (
        <div className="deliverable-body">
          <div className="deliverable-meta-grid">
            <div>
              <span className="meta-label">Worker</span>
              <span>{deliverable.workerName}</span>
            </div>
            <div>
              <span className="meta-label">Kind</span>
              <span className="badge badge-info">{deliverable.outputKind}</span>
            </div>
            <div>
              <span className="meta-label">Task ID</span>
              <code className="mono-chip">{deliverable.taskId}</code>
            </div>
            <div>
              <span className="meta-label">Created</span>
              <span>{new Date(deliverable.createdAt).toLocaleString()}</span>
            </div>
          </div>

          <div className="deliverable-summary">
            <span className="meta-label">Summary</span>
            <p>{deliverable.summary}</p>
          </div>

          {deliverable.patch && (
            <div className="deliverable-section">
              <div className="meta-label">Git Patch</div>
              <DiffBlock patch={deliverable.patch} />
            </div>
          )}

          {deliverable.plan && (
            <div className="deliverable-section">
              <div className="meta-label">
                Decomposition Plan ({deliverable.plan.subtasks.length} subtasks)
              </div>
              <p className="muted-note">{deliverable.plan.summary}</p>
              <div className="plan-subtask-list">
                {deliverable.plan.subtasks.map((st) => (
                  <div key={st.localId} className="plan-subtask-item">
                    <div className="plan-subtask-top">
                      <code className="mono-chip">{st.localId}</code>
                      <strong>{st.title}</strong>
                      <span className="badge badge-neutral">{st.target}</span>
                      <span className="badge badge-info">{st.minTier}</span>
                      <span className="badge badge-neutral">{st.outputKind}</span>
                    </div>
                    <div className="plan-subtask-brief">{st.brief}</div>
                    {st.allowedPaths.length > 0 && (
                      <div className="plan-subtask-paths">
                        Paths: {st.allowedPaths.map((p) => (
                          <code key={p} className="mono-chip">{p}</code>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {deliverable.content && (
            <div className="deliverable-section">
              <div className="meta-label">Content</div>
              <pre className="code-block">{deliverable.content}</pre>
            </div>
          )}
        </div>
      ) : blob ? (
        <div className="deliverable-body">
          <div className="muted-note">Content-Type: {blob.contentType}</div>
          {blob.rawText.includes('@@') && (blob.rawText.includes('--- ') || blob.rawText.includes('diff --git')) ? (
            <DiffBlock patch={blob.rawText} />
          ) : (
            <pre className="code-block">
              {blob.json ? JSON.stringify(blob.json, null, 2) : blob.rawText}
            </pre>
          )}
        </div>
      ) : null}
    </div>
  );
}
