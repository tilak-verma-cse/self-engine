import { useEffect, useMemo, useState } from 'react';
import type { BoardMessage, BrainDoc, TaskRecord } from '@self-engine/protocol';
import { fetchBrainDoc, fetchBrainDocs, saveBrainDoc } from '../api';
import { DiffViewer } from './DiffViewer';

interface BrainFilesTabProps {
  brainKeys: string[];
  brainDocsMap: Record<string, BrainDoc>;
  tasks: TaskRecord[];
  messages: BoardMessage[];
  authorName: string;
  onBrainDocLoaded: (doc: BrainDoc) => void;
  onNotify: (kind: 'info' | 'error', text: string) => void;
}

export function BrainFilesTab({
  brainKeys,
  brainDocsMap,
  tasks,
  messages,
  authorName,
  onBrainDocLoaded,
  onNotify
}: BrainFilesTabProps) {
  const [selectedKey, setSelectedKey] = useState<string>('');
  const [editorText, setEditorText] = useState<string>('');
  const [newKey, setNewKey] = useState('');
  const [loadingDoc, setLoadingDoc] = useState(false);
  const [saving, setSaving] = useState(false);
  const [blobInput, setBlobInput] = useState('');
  const [activeBlobRef, setActiveBlobRef] = useState<string | null>(null);

  // Load all brain docs on mount
  useEffect(() => {
    fetchBrainDocs()
      .then((res) => {
        for (const doc of res.docs) {
          onBrainDocLoaded(doc);
        }
        if (!selectedKey && res.docs.length > 0) {
          setSelectedKey(res.docs[0].key);
          setEditorText(res.docs[0].content);
        }
      })
      .catch(() => {
        // non-fatal if empty or hub temporarily unavailable
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const allKeys = useMemo(() => {
    const set = new Set<string>(brainKeys);
    for (const k of Object.keys(brainDocsMap)) set.add(k);
    return Array.from(set).sort();
  }, [brainKeys, brainDocsMap]);

  const currentDoc = selectedKey ? brainDocsMap[selectedKey] ?? null : null;
  const isDirty = currentDoc ? editorText !== currentDoc.content : editorText.length > 0;

  const recentDeliverables = useMemo(() => {
    const seen = new Set<string>();
    const items: Array<{ ref: string; label: string }> = [];
    for (const t of tasks) {
      if (t.deliverableRef && !seen.has(t.deliverableRef)) {
        seen.add(t.deliverableRef);
        items.push({ ref: t.deliverableRef, label: `Task: ${t.title}` });
      }
    }
    for (const m of messages) {
      if (m.deliverableRef && !seen.has(m.deliverableRef)) {
        seen.add(m.deliverableRef);
        items.push({ ref: m.deliverableRef, label: `Board: ${m.author} (#${m.room})` });
      }
    }
    return items.slice(0, 20);
  }, [tasks, messages]);

  const selectKey = async (key: string) => {
    setSelectedKey(key);
    const cached = brainDocsMap[key];
    if (cached) {
      setEditorText(cached.content);
      return;
    }
    setLoadingDoc(true);
    try {
      const res = await fetchBrainDoc(key);
      onBrainDocLoaded(res.doc);
      setEditorText(res.doc.content);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : `Failed to load brain doc "${key}"`);
    } finally {
      setLoadingDoc(false);
    }
  };

  const handleCreateDoc = async (e: React.FormEvent) => {
    e.preventDefault();
    const key = newKey.trim();
    if (!key) return;
    setSaving(true);
    try {
      const initial = `# ${key}\n\n`;
      const res = await saveBrainDoc(key, initial, authorName || 'cto');
      onBrainDocLoaded(res.doc);
      setSelectedKey(res.doc.key);
      setEditorText(res.doc.content);
      setNewKey('');
      onNotify('info', `Created brain doc "${res.doc.key}"`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to create brain doc');
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async () => {
    if (!selectedKey || saving) return;
    setSaving(true);
    try {
      const res = await saveBrainDoc(selectedKey, editorText, authorName || 'cto');
      onBrainDocLoaded(res.doc);
      setEditorText(res.doc.content);
      onNotify('info', `Saved "${res.doc.key}" (v${res.doc.version})`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to save brain doc');
    } finally {
      setSaving(false);
    }
  };

  const handleInspectBlob = (e: React.FormEvent) => {
    e.preventDefault();
    if (!blobInput.trim()) return;
    setActiveBlobRef(blobInput.trim());
  };

  return (
    <div className="tab-stack">
      <div className="brain-layout">
        {/* Sidebar: Brain Docs */}
        <aside className="panel brain-sidebar">
          <div className="panel-header">
            <h2>Shared Brain Docs</h2>
            <span className="muted-note">{allKeys.length}</span>
          </div>

          <form className="brain-new-form" onSubmit={handleCreateDoc}>
            <input
              type="text"
              className="input input-sm"
              placeholder="New doc key (e.g. architecture)"
              value={newKey}
              onChange={(e) => setNewKey(e.target.value)}
            />
            <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
              + Add
            </button>
          </form>

          <div className="brain-key-list">
            {allKeys.length === 0 ? (
              <div className="empty-state">No Brain docs yet. Create one above.</div>
            ) : (
              allKeys.map((key) => {
                const doc = brainDocsMap[key];
                const active = selectedKey === key;
                return (
                  <button
                    key={key}
                    type="button"
                    className={`brain-key-item ${active ? 'brain-key-active' : ''}`}
                    onClick={() => selectKey(key)}
                  >
                    <span className="brain-key-name">{key}</span>
                    {doc && <span className="badge badge-neutral">v{doc.version}</span>}
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* Main: Editor + Blob Viewer */}
        <div className="brain-main">
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>{selectedKey ? `Brain: ${selectedKey}` : 'Select a Brain Doc'}</h2>
                {currentDoc && (
                  <div className="brain-doc-meta">
                    <span className="badge badge-info">v{currentDoc.version}</span>
                    <span>Updated by {currentDoc.updatedBy}</span>
                    <span>· {new Date(currentDoc.updatedAt).toLocaleString()}</span>
                    {isDirty && <span className="badge badge-warn">Unsaved changes</span>}
                  </div>
                )}
              </div>
              {selectedKey && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={saving || loadingDoc}
                  onClick={handleSave}
                >
                  {saving ? 'Saving…' : 'Save Doc'}
                </button>
              )}
            </div>

            {loadingDoc ? (
              <div className="muted-note">Loading document…</div>
            ) : selectedKey ? (
              <textarea
                className="input brain-editor"
                rows={14}
                value={editorText}
                onChange={(e) => setEditorText(e.target.value)}
                placeholder="Write Markdown specs, architecture notes, API contracts…"
              />
            ) : (
              <div className="empty-state">
                Choose a Brain document on the left or create a new one to share context with the swarm.
              </div>
            )}
          </section>

          <section className="panel">
            <div className="panel-header">
              <h2>Deliverable &amp; Blob Inspector</h2>
              <span className="muted-note">{recentDeliverables.length} recent</span>
            </div>

            <form className="blob-lookup-form" onSubmit={handleInspectBlob}>
              <input
                type="text"
                className="input"
                placeholder="sha256:..."
                value={blobInput}
                onChange={(e) => setBlobInput(e.target.value)}
              />
              <button type="submit" className="btn btn-secondary">
                Inspect Blob
              </button>
            </form>

            {recentDeliverables.length > 0 && (
              <div className="recent-blobs">
                {recentDeliverables.map((item) => (
                  <button
                    key={item.ref}
                    type="button"
                    className={`pill-btn ${activeBlobRef === item.ref ? 'pill-active' : ''}`}
                    onClick={() => {
                      setBlobInput(item.ref);
                      setActiveBlobRef(item.ref);
                    }}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            )}

            {activeBlobRef && (
              <div className="blob-viewer-slot">
                <DiffViewer
                  blobRef={activeBlobRef}
                  onClose={() => setActiveBlobRef(null)}
                />
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
