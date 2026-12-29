import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  DISCOVERY_STAGES,
  type DiscoveryMission,
  type DiscoveryReport,
  type DiscoveryStage,
  type EvidenceItem,
  type EvidenceStance,
  type HypothesisStatus,
  type KnowledgeDoc,
  type KnowledgeDocKind
} from '@self-engine/protocol';
import { getHubUrl, getStoredToken } from '../api';

interface DiscoveryTabProps {
  onRefreshState: (opts?: { silent?: boolean }) => Promise<void>;
  onNotify: (kind: 'info' | 'error', text: string) => void;
}

type EvidenceFilter = 'all' | 'supporting' | 'contradicting' | 'neutral' | 'contradictions';

const STAGE_LABELS: Record<DiscoveryStage, string> = {
  explore: '1. Explore',
  cross_check: '2. Cross-Check',
  synthesize: '3. Synthesize',
  critique: '4. Critique'
};

function discoveryUrl(path: string): string {
  const base = getHubUrl();
  if (!base) return path;
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

async function discoveryFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const token = getStoredToken();
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  const res = await fetch(discoveryUrl(path), {
    ...init,
    headers,
    credentials: 'include'
  });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) message = data.error;
    } catch {
      // ignore parse failure
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

function downloadFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function stanceBadgeClass(stance: EvidenceStance): string {
  if (stance === 'supporting') return 'badge-ok';
  if (stance === 'contradicting') return 'badge-danger';
  return 'badge-neutral';
}

function hypothesisBadgeClass(status: HypothesisStatus): string {
  if (status === 'supported') return 'badge-ok';
  if (status === 'refuted') return 'badge-danger';
  if (status === 'uncertain') return 'badge-warn';
  return 'badge-info';
}

export function DiscoveryTab({ onRefreshState, onNotify }: DiscoveryTabProps) {
  const [missions, setMissions] = useState<DiscoveryMission[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  // Create mission form
  const [newTitle, setNewTitle] = useState('');
  const [newPrompt, setNewPrompt] = useState('');
  const [newHypotheses, setNewHypotheses] = useState('');

  // Knowledge ingestion form
  const [docTitle, setDocTitle] = useState('');
  const [docKind, setDocKind] = useState<KnowledgeDocKind>('note');
  const [docPathOrUrl, setDocPathOrUrl] = useState('');
  const [docContent, setDocContent] = useState('');
  const [docTags, setDocTags] = useState('');

  // Evidence form & filter
  const [evidenceFilter, setEvidenceFilter] = useState<EvidenceFilter>('all');
  const [evClaim, setEvClaim] = useState('');
  const [evSource, setEvSource] = useState('');
  const [evConfidence, setEvConfidence] = useState(0.75);
  const [evStance, setEvStance] = useState<EvidenceStance>('supporting');
  const [evTags, setEvTags] = useState('');
  const [evHypothesisId, setEvHypothesisId] = useState('');
  const [evVerified, setEvVerified] = useState(false);

  const loadMissions = useCallback(async () => {
    try {
      const res = await discoveryFetch<{ missions: DiscoveryMission[] }>(
        '/api/discovery/missions'
      );
      setMissions(res.missions);
      setSelectedId((prev) => {
        if (prev && res.missions.some((m) => m.id === prev)) return prev;
        return res.missions[0]?.id ?? null;
      });
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to load discovery missions');
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadMissions();
  }, [loadMissions]);

  const upsertMission = (updated: DiscoveryMission) => {
    setMissions((prev) => {
      const idx = prev.findIndex((m) => m.id === updated.id);
      if (idx === -1) return [updated, ...prev];
      const next = prev.slice();
      next[idx] = updated;
      return next;
    });
    setSelectedId(updated.id);
  };

  const selected = useMemo(
    () => missions.find((m) => m.id === selectedId) ?? null,
    [missions, selectedId]
  );

  const filteredEvidence = useMemo(() => {
    if (!selected) return [];
    switch (evidenceFilter) {
      case 'supporting':
        return selected.evidence.filter((e) => e.stance === 'supporting');
      case 'contradicting':
        return selected.evidence.filter((e) => e.stance === 'contradicting');
      case 'neutral':
        return selected.evidence.filter((e) => e.stance === 'neutral');
      case 'contradictions':
        return selected.evidence.filter((e) => e.contradiction || e.stance === 'contradicting');
      default:
        return selected.evidence;
    }
  }, [selected, evidenceFilter]);

  const contradictionCount = useMemo(() => {
    if (!selected) return 0;
    return selected.evidence.filter((e) => e.contradiction || e.stance === 'contradicting').length;
  }, [selected]);

  const handleCreateMission = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim() || !newPrompt.trim()) return;
    setBusy(true);
    try {
      const hypotheses = newHypotheses
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const res = await discoveryFetch<{ mission: DiscoveryMission }>('/api/discovery/missions', {
        method: 'POST',
        body: JSON.stringify({
          title: newTitle.trim(),
          prompt: newPrompt.trim(),
          hypotheses
        })
      });
      upsertMission(res.mission);
      setNewTitle('');
      setNewPrompt('');
      setNewHypotheses('');
      onNotify('info', `Created discovery mission "${res.mission.title}"`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to create discovery mission');
    } finally {
      setBusy(false);
    }
  };

  const handleAdvanceStage = async (stage?: DiscoveryStage) => {
    if (!selected) return;
    setBusy(true);
    try {
      const res = await discoveryFetch<{ mission: DiscoveryMission }>(
        `/api/discovery/missions/${encodeURIComponent(selected.id)}/stage`,
        {
          method: 'POST',
          body: JSON.stringify(stage ? { stage } : {})
        }
      );
      upsertMission(res.mission);
      onNotify('info', `Mission stage updated to "${res.mission.stage}"`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to update stage');
    } finally {
      setBusy(false);
    }
  };

  const handleIngestDoc = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected || !docTitle.trim()) return;
    setBusy(true);
    try {
      const tags = docTags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const res = await discoveryFetch<{ mission: DiscoveryMission; doc: KnowledgeDoc }>(
        `/api/discovery/missions/${encodeURIComponent(selected.id)}/docs`,
        {
          method: 'POST',
          body: JSON.stringify({
            title: docTitle.trim(),
            kind: docKind,
            pathOrUrl: docPathOrUrl.trim(),
            content: docContent,
            tags
          })
        }
      );
      upsertMission(res.mission);
      setDocTitle('');
      setDocPathOrUrl('');
      setDocContent('');
      setDocTags('');
      onNotify('info', `Ingested knowledge doc "${res.doc.title}"`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to ingest knowledge doc');
    } finally {
      setBusy(false);
    }
  };

  const handleAddEvidence = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected || !evClaim.trim() || !evSource.trim()) return;
    setBusy(true);
    try {
      const tags = evTags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const res = await discoveryFetch<{ mission: DiscoveryMission; evidence: EvidenceItem }>(
        `/api/discovery/missions/${encodeURIComponent(selected.id)}/evidence`,
        {
          method: 'POST',
          body: JSON.stringify({
            claim: evClaim.trim(),
            source: evSource.trim(),
            confidence: evConfidence,
            stance: evStance,
            verified: evVerified,
            tags,
            hypothesisIds: evHypothesisId ? [evHypothesisId] : []
          })
        }
      );
      upsertMission(res.mission);
      setEvClaim('');
      setEvSource('');
      setEvTags('');
      setEvVerified(false);
      onNotify('info', `Added evidence item (${res.evidence.stance})`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to add evidence');
    } finally {
      setBusy(false);
    }
  };

  const handlePatchEvidence = async (
    evidenceId: string,
    updates: {
      verified?: boolean;
      stance?: EvidenceStance;
      confidence?: number;
      contradiction?: boolean;
    }
  ) => {
    if (!selected) return;
    setBusy(true);
    try {
      const res = await discoveryFetch<{ mission: DiscoveryMission; evidence: EvidenceItem }>(
        `/api/discovery/missions/${encodeURIComponent(selected.id)}/evidence/${encodeURIComponent(evidenceId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify(updates)
        }
      );
      upsertMission(res.mission);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to cross-check evidence');
    } finally {
      setBusy(false);
    }
  };

  const handleGenerateReport = async () => {
    if (!selected) return;
    setBusy(true);
    try {
      const res = await discoveryFetch<{ mission: DiscoveryMission; report: DiscoveryReport }>(
        `/api/discovery/missions/${encodeURIComponent(selected.id)}/report`,
        { method: 'POST', body: JSON.stringify({}) }
      );
      upsertMission(res.mission);
      onNotify('info', `Generated Discovery Report (${res.report.contradictions.length} contradictions)`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to generate report');
    } finally {
      setBusy(false);
    }
  };

  const handleHandoff = async () => {
    if (!selected) return;
    setBusy(true);
    try {
      const res = await discoveryFetch<{
        mission: DiscoveryMission;
        handoffMissionId: string;
      }>(`/api/discovery/missions/${encodeURIComponent(selected.id)}/handoff`, {
        method: 'POST',
        body: JSON.stringify({})
      });
      upsertMission(res.mission);
      await onRefreshState({ silent: true });
      onNotify(
        'info',
        `Handed off to Software Swarm (mission ID: ${res.handoffMissionId})`
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to hand off to Software Swarm');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="tab-stack">
      <div className="brain-layout">
        {/* Sidebar: Missions & Create Form */}
        <aside className="panel brain-sidebar">
          <div className="panel-header">
            <h2>Discovery Missions</h2>
            <span className="muted-note">{missions.length}</span>
          </div>

          <form
            className="brain-new-form"
            style={{ flexDirection: 'column', gap: '0.5rem' }}
            onSubmit={handleCreateMission}
          >
            <input
              type="text"
              className="input input-sm"
              placeholder="Mission title"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
            />
            <textarea
              className="input input-sm"
              rows={2}
              placeholder="Research question / prompt"
              value={newPrompt}
              onChange={(e) => setNewPrompt(e.target.value)}
            />
            <textarea
              className="input input-sm"
              rows={2}
              placeholder="Initial hypotheses (one per line)"
              value={newHypotheses}
              onChange={(e) => setNewHypotheses(e.target.value)}
            />
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
              + New Discovery Mission
            </button>
          </form>

          <div className="brain-key-list">
            {loading ? (
              <div className="muted-note">Loading discovery missions…</div>
            ) : missions.length === 0 ? (
              <div className="empty-state">
                No discovery missions yet. Create one above to start researching.
              </div>
            ) : (
              missions.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className={`brain-key-item ${selectedId === m.id ? 'brain-key-active' : ''}`}
                  onClick={() => setSelectedId(m.id)}
                >
                  <span className="brain-key-name">{m.title}</span>
                  <span className="badge badge-neutral">{m.stage}</span>
                </button>
              ))
            )}
          </div>
        </aside>

        {/* Main Panel */}
        <div className="brain-main">
          {!selected ? (
            <section className="panel">
              <div className="empty-state">
                Select or create a Discovery Mission to track hypotheses, ingest docs, cross-check
                evidence, generate reports, and hand off to the Software Swarm.
              </div>
            </section>
          ) : (
            <>
              {/* Mission Header & 4-Stage Pipeline */}
              <section className="panel">
                <div className="panel-header">
                  <div>
                    <h2>{selected.title}</h2>
                    <p className="muted-note">{selected.prompt}</p>
                    <div className="brain-doc-meta" style={{ marginTop: '0.4rem' }}>
                      <span className="badge badge-info">{selected.status}</span>
                      <span>· {selected.docs.length} docs</span>
                      <span>· {selected.evidence.length} evidence</span>
                      {contradictionCount > 0 && (
                        <span className="badge badge-danger">
                          {contradictionCount} contradiction(s)
                        </span>
                      )}
                      {selected.handoffMissionId && (
                        <span className="badge badge-ok">
                          Handed off: {selected.handoffMissionId}
                        </span>
                      )}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy}
                      onClick={() => handleAdvanceStage()}
                    >
                      Advance Stage →
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busy}
                      onClick={handleHandoff}
                    >
                      Hand off to Software Swarm
                    </button>
                  </div>
                </div>

                {/* 4-Stage Pipeline Bar */}
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
                    gap: '0.5rem',
                    marginTop: '0.75rem'
                  }}
                >
                  {DISCOVERY_STAGES.map((stage, idx) => {
                    const currentIdx = DISCOVERY_STAGES.indexOf(selected.stage);
                    const isActive = stage === selected.stage;
                    const isDone = idx < currentIdx || selected.status === 'completed';
                    return (
                      <button
                        key={stage}
                        type="button"
                        className={`pill-btn ${isActive ? 'pill-active' : ''}`}
                        style={{
                          textAlign: 'center',
                          fontWeight: isActive ? 700 : 500,
                          opacity: isDone || isActive ? 1 : 0.7
                        }}
                        disabled={busy}
                        onClick={() => handleAdvanceStage(stage)}
                      >
                        {isDone && !isActive ? '✓ ' : ''}
                        {STAGE_LABELS[stage]}
                      </button>
                    );
                  })}
                </div>
              </section>

              {/* Hypotheses */}
              <section className="panel">
                <div className="panel-header">
                  <h2>Hypotheses</h2>
                  <span className="muted-note">{selected.hypotheses.length}</span>
                </div>
                {selected.hypotheses.length === 0 ? (
                  <div className="empty-state">No hypotheses recorded for this mission.</div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                    {selected.hypotheses.map((h) => (
                      <div
                        key={h.id}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '0.75rem',
                          padding: '0.6rem 0.75rem',
                          borderRadius: '8px',
                          border: '1px solid var(--border-subtle, #2a2f3a)'
                        }}
                      >
                        <span>{h.statement}</span>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                          <span className="muted-note">{h.evidenceIds.length} evidence</span>
                          <span className={`badge ${hypothesisBadgeClass(h.status)}`}>
                            {h.status}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Evidence Board */}
              <section className="panel">
                <div className="panel-header">
                  <h2>Evidence Board</h2>
                  <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                    {(
                      ['all', 'supporting', 'contradicting', 'neutral', 'contradictions'] as const
                    ).map((f) => (
                      <button
                        key={f}
                        type="button"
                        className={`pill-btn ${evidenceFilter === f ? 'pill-active' : ''}`}
                        onClick={() => setEvidenceFilter(f)}
                      >
                        {f === 'contradictions' ? `contradictions (${contradictionCount})` : f}
                      </button>
                    ))}
                  </div>
                </div>

                <form
                  onSubmit={handleAddEvidence}
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '2fr 1.2fr 0.8fr 0.8fr',
                    gap: '0.5rem',
                    marginBottom: '0.85rem'
                  }}
                >
                  <input
                    type="text"
                    className="input input-sm"
                    placeholder="Evidence claim"
                    value={evClaim}
                    onChange={(e) => setEvClaim(e.target.value)}
                  />
                  <input
                    type="text"
                    className="input input-sm"
                    placeholder="Source (file, URL, study)"
                    value={evSource}
                    onChange={(e) => setEvSource(e.target.value)}
                  />
                  <select
                    className="input input-sm"
                    value={evStance}
                    onChange={(e) => setEvStance(e.target.value as EvidenceStance)}
                  >
                    <option value="supporting">supporting</option>
                    <option value="contradicting">contradicting</option>
                    <option value="neutral">neutral</option>
                  </select>
                  <input
                    type="number"
                    min={0}
                    max={1}
                    step={0.05}
                    className="input input-sm"
                    value={evConfidence}
                    onChange={(e) => setEvConfidence(Number(e.target.value))}
                    title="Confidence (0..1)"
                  />
                  <input
                    type="text"
                    className="input input-sm"
                    placeholder="Tags (comma-separated)"
                    value={evTags}
                    onChange={(e) => setEvTags(e.target.value)}
                  />
                  <select
                    className="input input-sm"
                    value={evHypothesisId}
                    onChange={(e) => setEvHypothesisId(e.target.value)}
                  >
                    <option value="">Link hypothesis (optional)</option>
                    {selected.hypotheses.map((h) => (
                      <option key={h.id} value={h.id}>
                        {h.statement.slice(0, 48)}
                      </option>
                    ))}
                  </select>
                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '0.35rem',
                      fontSize: '0.85rem'
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={evVerified}
                      onChange={(e) => setEvVerified(e.target.checked)}
                    />
                    Verified
                  </label>
                  <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
                    + Add Evidence
                  </button>
                </form>

                {filteredEvidence.length === 0 ? (
                  <div className="empty-state">No evidence items match the current filter.</div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                    {filteredEvidence.map((item) => (
                      <div
                        key={item.id}
                        style={{
                          padding: '0.7rem 0.85rem',
                          borderRadius: '8px',
                          border: item.contradiction
                            ? '1px solid #d9534f'
                            : '1px solid var(--border-subtle, #2a2f3a)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '0.35rem'
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'flex-start',
                            gap: '0.5rem'
                          }}
                        >
                          <div>
                            <strong>{item.claim}</strong>
                            <div className="muted-note" style={{ fontSize: '0.82rem' }}>
                              Source: {item.source} · Confidence: {Math.round(item.confidence * 100)}%
                              {item.tags.length > 0 ? ` · Tags: ${item.tags.join(', ')}` : ''}
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                            <span className={`badge ${stanceBadgeClass(item.stance)}`}>
                              {item.stance}
                            </span>
                            {item.verified && <span className="badge badge-ok">verified</span>}
                            {item.contradiction && (
                              <span className="badge badge-danger">contradiction</span>
                            )}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            disabled={busy}
                            onClick={() =>
                              handlePatchEvidence(item.id, { verified: !item.verified })
                            }
                          >
                            {item.verified ? 'Mark Unverified' : 'Verify'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            disabled={busy}
                            onClick={() =>
                              handlePatchEvidence(item.id, {
                                stance:
                                  item.stance === 'supporting' ? 'contradicting' : 'supporting'
                              })
                            }
                          >
                            Flip Stance
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Knowledge Ingestion Panel */}
              <section className="panel">
                <div className="panel-header">
                  <h2>Knowledge Ingestion</h2>
                  <span className="muted-note">{selected.docs.length} docs</span>
                </div>
                <form
                  onSubmit={handleIngestDoc}
                  style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}
                >
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: '1.5fr 0.7fr 1.5fr',
                      gap: '0.5rem'
                    }}
                  >
                    <input
                      type="text"
                      className="input input-sm"
                      placeholder="Doc title"
                      value={docTitle}
                      onChange={(e) => setDocTitle(e.target.value)}
                    />
                    <select
                      className="input input-sm"
                      value={docKind}
                      onChange={(e) => setDocKind(e.target.value as KnowledgeDocKind)}
                    >
                      <option value="note">note</option>
                      <option value="file">file</option>
                      <option value="pdf">pdf</option>
                      <option value="url">url</option>
                    </select>
                    <input
                      type="text"
                      className="input input-sm"
                      placeholder="Local path or URL"
                      value={docPathOrUrl}
                      onChange={(e) => setDocPathOrUrl(e.target.value)}
                    />
                  </div>
                  <textarea
                    className="input input-sm"
                    rows={3}
                    placeholder="Paste note content or excerpt…"
                    value={docContent}
                    onChange={(e) => setDocContent(e.target.value)}
                  />
                  <div style={{ display: 'flex', gap: '0.5rem' }}>
                    <input
                      type="text"
                      className="input input-sm"
                      placeholder="Tags (comma-separated)"
                      value={docTags}
                      onChange={(e) => setDocTags(e.target.value)}
                    />
                    <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
                      Ingest Doc
                    </button>
                  </div>
                </form>

                {selected.docs.length > 0 && (
                  <div style={{ marginTop: '0.75rem', display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                    {selected.docs.map((doc) => (
                      <div
                        key={doc.id}
                        style={{
                          padding: '0.5rem 0.7rem',
                          borderRadius: '6px',
                          border: '1px solid var(--border-subtle, #2a2f3a)'
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                          <strong>{doc.title}</strong>
                          <span className="badge badge-neutral">{doc.kind}</span>
                        </div>
                        {doc.pathOrUrl && (
                          <div className="muted-note" style={{ fontSize: '0.8rem' }}>
                            {doc.pathOrUrl}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Discovery Report & Export */}
              <section className="panel">
                <div className="panel-header">
                  <h2>Discovery Report</h2>
                  <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busy}
                      onClick={handleGenerateReport}
                    >
                      {selected.report ? 'Regenerate Report' : 'Generate Report'}
                    </button>
                    {selected.report && (
                      <>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() =>
                            downloadFile(
                              `${selected.id}-report.md`,
                              selected.report!.markdown,
                              'text/markdown;charset=utf-8'
                            )
                          }
                        >
                          Export Markdown
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() =>
                            downloadFile(
                              `${selected.id}-report.json`,
                              JSON.stringify(selected.report, null, 2),
                              'application/json;charset=utf-8'
                            )
                          }
                        >
                          Export JSON
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {!selected.report ? (
                  <div className="empty-state">
                    Click <strong>Generate Report</strong> to synthesize key findings,
                    contradictions, follow-up questions, and next steps.
                  </div>
                ) : (
                  <pre
                    style={{
                      whiteSpace: 'pre-wrap',
                      fontSize: '0.85rem',
                      padding: '0.75rem',
                      borderRadius: '8px',
                      background: 'rgba(0,0,0,0.2)',
                      maxHeight: '360px',
                      overflow: 'auto'
                    }}
                  >
                    {selected.report.markdown}
                  </pre>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
