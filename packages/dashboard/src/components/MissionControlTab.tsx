import { useMemo, useState } from 'react';
import type { BoardMessage, TaskRecord, WorkerProfile } from '@self-engine/protocol';
import '../styles/mission-control.css';

type ContainerStatus = 'ready' | 'busy' | 'cooldown' | 'needs_login';
type MissionMode = 'discovery' | 'software' | 'hybrid';

interface WebAiContainer {
  id: string;
  label: string;
  provider: 'Gemini' | 'Claude' | 'ChatGPT' | 'Perplexity' | 'NotebookLM' | 'Grok';
  monogram: string;
  model: string;
  tags: string[];
  status: ContainerStatus;
  quotaPct: number;
  activeTask?: string;
}

interface MissionStage {
  id: string;
  label: string;
  owner: string;
  status: 'done' | 'active' | 'pending';
}

interface ControlMission {
  id: string;
  title: string;
  mode: MissionMode;
  stages: MissionStage[];
  confidencePct: number;
}

interface ToolApproval {
  id: string;
  tool: string;
  tier: 'write' | 'exec';
  target: string;
  reason: string;
  status: 'pending' | 'approved' | 'rejected';
}

interface EvidenceCard {
  id: string;
  claim: string;
  source: string;
  confidence: number;
  stance: 'supporting' | 'contradicting';
}

interface OrchestratorEvent {
  id: string;
  time: string;
  actor: string;
  text: string;
}

interface MissionControlTabProps {
  workers: WorkerProfile[];
  tasks: TaskRecord[];
  messages: BoardMessage[];
  onNotify: (kind: 'info' | 'error', text: string) => void;
}

const INITIAL_CONTAINERS: WebAiContainer[] = [
  {
    id: 'ctr-gemini-1',
    label: 'Gemini · Account #1',
    provider: 'Gemini',
    monogram: 'G',
    model: 'Gemini 2.5 Pro · Deep Research',
    tags: ['Deep Research', 'Long Context'],
    status: 'busy',
    quotaPct: 84,
    activeTask: 'Cross-checking architecture sources'
  },
  {
    id: 'ctr-claude-1',
    label: 'Claude · Seat #2',
    provider: 'Claude',
    monogram: 'C',
    model: 'Claude Sonnet 4',
    tags: ['Best for Code', 'Synthesis'],
    status: 'ready',
    quotaPct: 92
  },
  {
    id: 'ctr-chatgpt-1',
    label: 'ChatGPT · Seat #3',
    provider: 'ChatGPT',
    monogram: 'O',
    model: 'ChatGPT o3 · Reasoning',
    tags: ['Reasoning', 'Skeptic'],
    status: 'ready',
    quotaPct: 76
  },
  {
    id: 'ctr-perplexity-1',
    label: 'Perplexity · Seat #4',
    provider: 'Perplexity',
    monogram: 'P',
    model: 'Sonar Deep Search',
    tags: ['Live Citations', 'Fact-Check'],
    status: 'cooldown',
    quotaPct: 28
  },
  {
    id: 'ctr-notebooklm-1',
    label: 'NotebookLM · Seat #5',
    provider: 'NotebookLM',
    monogram: 'N',
    model: 'Source Grounding',
    tags: ['PDF & Notes', 'Study'],
    status: 'ready',
    quotaPct: 100
  }
];

const INITIAL_MISSIONS: ControlMission[] = [
  {
    id: 'msn-1',
    title: 'Multi-Container Web AI Routing & Discovery Benchmark',
    mode: 'discovery',
    confidencePct: 88,
    stages: [
      { id: 's1', label: 'Explore', owner: 'Gemini · Account #1', status: 'done' },
      { id: 's2', label: 'Cross-Check', owner: 'ChatGPT · Seat #3', status: 'active' },
      { id: 's3', label: 'Synthesize', owner: 'Claude · Seat #2', status: 'pending' },
      { id: 's4', label: 'Critique', owner: 'Perplexity · Seat #4', status: 'pending' }
    ]
  }
];

const INITIAL_APPROVALS: ToolApproval[] = [
  {
    id: 'apr-1',
    tool: 'write_file',
    tier: 'write',
    target: 'packages/desktop/src/smart-bridge.ts',
    reason: 'Update hybrid bridge timeout for Deep Research tabs',
    status: 'pending'
  },
  {
    id: 'apr-2',
    tool: 'run_command',
    tier: 'exec',
    target: 'npm test -- packages/desktop',
    reason: 'Verify container routing tests after persona update',
    status: 'pending'
  }
];

const INITIAL_EVIDENCE: EvidenceCard[] = [
  {
    id: 'ev-1',
    claim: 'Isolated Electron partitions keep 5+ Google/AI sessions under 1.1 GB RAM vs ~4.2 GB in Docker.',
    source: 'Local Telemetry · Benchmark #4',
    confidence: 0.94,
    stance: 'supporting'
  },
  {
    id: 'ev-2',
    claim: 'Perplexity Sonar rate-limits burst parallel queries after 12 req/min on free tier.',
    source: 'Perplexity · Seat #4 Cooldown Log',
    confidence: 0.89,
    stance: 'contradicting'
  }
];

const INITIAL_EVENTS: OrchestratorEvent[] = [
  {
    id: 'log-1',
    time: 'Just now',
    actor: 'One Mind (CTO)',
    text: 'Routed Cross-Check stage to ChatGPT · Seat #3 (Reasoning score 96, 76% quota available).'
  },
  {
    id: 'log-2',
    time: '2m ago',
    actor: 'Smart Bridge',
    text: 'Perplexity · Seat #4 entered cooldown — traffic auto-failed over to Gemini · Account #1.'
  },
  {
    id: 'log-3',
    time: '5m ago',
    actor: 'Tool Bridge',
    text: 'Auto-approved read-only git_status & search_files within /home/tilak/Documents/Self Engine.'
  }
];

export function MissionControlTab({
  workers,
  tasks,
  messages,
  onNotify
}: MissionControlTabProps) {
  const [paused, setPaused] = useState(false);
  const [containers, setContainers] = useState<WebAiContainer[]>(INITIAL_CONTAINERS);
  const [selectedContainerId, setSelectedContainerId] = useState<string>(INITIAL_CONTAINERS[0].id);
  const [missions, setMissions] = useState<ControlMission[]>(INITIAL_MISSIONS);
  const [activeMissionId, setActiveMissionId] = useState<string>(INITIAL_MISSIONS[0].id);
  const [approvals, setApprovals] = useState<ToolApproval[]>(INITIAL_APPROVALS);
  const [evidence] = useState<EvidenceCard[]>(INITIAL_EVIDENCE);
  const [events, setEvents] = useState<OrchestratorEvent[]>(INITIAL_EVENTS);

  const [newMissionTitle, setNewMissionTitle] = useState('');
  const [newMissionMode, setNewMissionMode] = useState<MissionMode>('discovery');
  const [showAddContainer, setShowAddContainer] = useState(false);
  const [newContainerLabel, setNewContainerLabel] = useState('');
  const [newContainerProvider, setNewContainerProvider] =
    useState<WebAiContainer['provider']>('Gemini');

  const activeMission = useMemo(
    () => missions.find((m) => m.id === activeMissionId) ?? missions[0],
    [missions, activeMissionId]
  );

  const readyCount = containers.filter((c) => c.status === 'ready' || c.status === 'busy').length;
  const pendingApprovalsCount = approvals.filter((a) => a.status === 'pending').length;

  const pushEvent = (actor: string, text: string) => {
    setEvents((prev) => [
      { id: `ev-${Date.now()}`, time: 'Just now', actor, text },
      ...prev.slice(0, 24)
    ]);
  };

  const handleLaunchMission = (e: React.FormEvent) => {
    e.preventDefault();
    const title = newMissionTitle.trim();
    if (!title) return;

    const stageLabels =
      newMissionMode === 'software'
        ? ['Plan', 'Build', 'Verify', 'Merge']
        : newMissionMode === 'hybrid'
          ? ['Discover', 'Spec', 'Prototype', 'Verify']
          : ['Explore', 'Cross-Check', 'Synthesize', 'Critique'];

    const available = containers.filter((c) => c.status !== 'cooldown' && c.status !== 'needs_login');
    const pick = (idx: number) =>
      available.length > 0 ? available[idx % available.length].label : 'Unassigned';

    const created: ControlMission = {
      id: `msn-${Date.now()}`,
      title,
      mode: newMissionMode,
      confidencePct: 65,
      stages: stageLabels.map((label, idx) => ({
        id: `st-${idx}`,
        label,
        owner: pick(idx),
        status: idx === 0 ? 'active' : 'pending'
      }))
    };

    setMissions((prev) => [created, ...prev]);
    setActiveMissionId(created.id);
    setNewMissionTitle('');
    pushEvent(
      'One Mind (CTO)',
      `Launched ${newMissionMode} mission "${title}" → assigned ${stageLabels[0]} to ${pick(0)}.`
    );
    onNotify('info', `Mission launched: ${title}`);
  };

  const handleAdvanceStage = () => {
    if (!activeMission) return;
    setMissions((prev) =>
      prev.map((m) => {
        if (m.id !== activeMission.id) return m;
        const activeIdx = m.stages.findIndex((s) => s.status === 'active');
        if (activeIdx === -1) return m;
        const nextStages = m.stages.map((s, idx) => {
          if (idx === activeIdx) return { ...s, status: 'done' as const };
          if (idx === activeIdx + 1) return { ...s, status: 'active' as const };
          return s;
        });
        return {
          ...m,
          confidencePct: Math.min(99, m.confidencePct + 7),
          stages: nextStages
        };
      })
    );
    pushEvent('One Mind (CTO)', `Advanced "${activeMission.title}" to next pipeline stage.`);
  };

  const handleApproval = (id: string, decision: 'approved' | 'rejected') => {
    const target = approvals.find((a) => a.id === id);
    setApprovals((prev) =>
      prev.map((a) => (a.id === id ? { ...a, status: decision } : a))
    );
    if (target) {
      pushEvent(
        'CEO Approval',
        `${decision === 'approved' ? 'Approved' : 'Rejected'} ${target.tool} (${target.target}).`
      );
      onNotify(
        decision === 'approved' ? 'info' : 'error',
        `Tool ${target.tool} ${decision}`
      );
    }
  };

  const handleToggleContainerStatus = (id: string) => {
    setContainers((prev) =>
      prev.map((c) => {
        if (c.id !== id) return c;
        const nextStatus: ContainerStatus =
          c.status === 'cooldown' ? 'ready' : c.status === 'ready' ? 'busy' : 'cooldown';
        pushEvent('Smart Bridge', `${c.label} switched to ${nextStatus}.`);
        return {
          ...c,
          status: nextStatus,
          quotaPct: nextStatus === 'ready' ? Math.max(c.quotaPct, 75) : c.quotaPct
        };
      })
    );
  };

  const handleAddContainer = (e: React.FormEvent) => {
    e.preventDefault();
    const label = newContainerLabel.trim() || `${newContainerProvider} · Seat #${containers.length + 1}`;
    const created: WebAiContainer = {
      id: `ctr-${Date.now()}`,
      label,
      provider: newContainerProvider,
      monogram: newContainerProvider.slice(0, 1).toUpperCase(),
      model: `${newContainerProvider} Web Session`,
      tags: ['Isolated Partition', 'Auto-Detected'],
      status: 'ready',
      quotaPct: 100
    };
    setContainers((prev) => [...prev, created]);
    setSelectedContainerId(created.id);
    setNewContainerLabel('');
    setShowAddContainer(false);
    pushEvent('Container Fleet', `Mounted isolated container "${label}" (${newContainerProvider}).`);
    onNotify('info', `Added container ${label}`);
  };

  return (
    <section className="mc-root" aria-label="Mission Control">
      {/* Top Liquid Glass Telemetry Ribbon */}
      <div className="mc-glass mc-ribbon">
        <div className="mc-ribbon-left">
          <div className={`mc-pulse-pill ${paused ? 'paused' : ''}`}>
            <span className="mc-pulse-dot" />
            <span>{paused ? 'One Mind · Paused' : 'One Mind · Active'}</span>
          </div>
          <div className="mc-title-wrap">
            <h2 className="mc-title">Mission Control</h2>
            <span className="mc-subtitle">
              Liquid Glass Command Deck · Isolated Web AI Containers · Scoped Laptop Tools
            </span>
          </div>
        </div>

        <div className="mc-kpi-row">
          <div className="mc-glass-subtle mc-kpi">
            <span className="mc-kpi-label">Containers</span>
            <span className="mc-kpi-value accent">
              {readyCount}/{containers.length}
            </span>
          </div>
          <div className="mc-glass-subtle mc-kpi">
            <span className="mc-kpi-label">Hub Workers</span>
            <span className="mc-kpi-value">{workers.length}</span>
          </div>
          <div className="mc-glass-subtle mc-kpi">
            <span className="mc-kpi-label">Missions</span>
            <span className="mc-kpi-value success">{missions.length + tasks.length}</span>
          </div>
          <div className="mc-glass-subtle mc-kpi">
            <span className="mc-kpi-label">CEO Queue</span>
            <span className={`mc-kpi-value ${pendingApprovalsCount > 0 ? 'warn' : 'success'}`}>
              {pendingApprovalsCount}
            </span>
          </div>
          <button
            type="button"
            className={`mc-btn ${paused ? 'mc-btn-success' : 'mc-btn-danger'}`}
            onClick={() => {
              setPaused((p) => !p);
              pushEvent('CEO', paused ? 'Resumed One Mind orchestration.' : 'Paused One Mind orchestration.');
            }}
          >
            {paused ? '▶ Resume Swarm' : '❚❚ Pause Swarm'}
          </button>
        </div>
      </div>

      {/* 3-Column Liquid Glass Command Deck */}
      <div className="mc-deck">
        {/* LEFT COLUMN: Web AI Container Fleet */}
        <div className="mc-glass mc-panel">
          <div className="mc-panel-header">
            <span className="mc-panel-title">Web AI Container Fleet</span>
            <button
              type="button"
              className="mc-btn mc-btn-primary mc-btn-xs"
              onClick={() => setShowAddContainer((v) => !v)}
            >
              {showAddContainer ? 'Close' : '+ Container'}
            </button>
          </div>

          {showAddContainer && (
            <form className="mc-glass-subtle mc-add-form" onSubmit={handleAddContainer}>
              <input
                type="text"
                className="mc-input"
                placeholder="Container label (e.g. Gemini · Account #2)"
                value={newContainerLabel}
                onChange={(e) => setNewContainerLabel(e.target.value)}
              />
              <select
                className="mc-input"
                value={newContainerProvider}
                onChange={(e) =>
                  setNewContainerProvider(e.target.value as WebAiContainer['provider'])
                }
              >
                <option value="Gemini">Google Gemini</option>
                <option value="Claude">Claude</option>
                <option value="ChatGPT">ChatGPT</option>
                <option value="Perplexity">Perplexity</option>
                <option value="NotebookLM">NotebookLM</option>
                <option value="Grok">Grok</option>
              </select>
              <button type="submit" className="mc-btn mc-btn-primary mc-btn-xs">
                Mount Isolated Session
              </button>
            </form>
          )}

          <div className="mc-container-list">
            {containers.map((c) => (
              <div
                key={c.id}
                className={`mc-glass-subtle mc-container-card ${
                  selectedContainerId === c.id ? 'selected' : ''
                }`}
                onClick={() => setSelectedContainerId(c.id)}
              >
                <div className="mc-container-top">
                  <div className="mc-container-id">
                    <div className="mc-provider-orb">{c.monogram}</div>
                    <div>
                      <div className="mc-container-name">{c.label}</div>
                      <div className="mc-container-model">{c.model}</div>
                    </div>
                  </div>
                  <span
                    className={`mc-status-dot mc-status-${c.status}`}
                    title={`Status: ${c.status}`}
                  />
                </div>

                <div className="mc-tags">
                  {c.tags.map((t) => (
                    <span key={t} className="mc-tag">
                      {t}
                    </span>
                  ))}
                </div>

                <div className="mc-quota-bar" title={`Quota remaining: ${c.quotaPct}%`}>
                  <div className="mc-quota-fill" style={{ width: `${c.quotaPct}%` }} />
                </div>

                <div className="mc-container-footer">
                  <span>
                    {c.status === 'cooldown'
                      ? 'Cooldown · Auto-failover'
                      : c.activeTask
                        ? c.activeTask
                        : `Quota ${c.quotaPct}%`}
                  </span>
                  <button
                    type="button"
                    className="mc-btn mc-btn-xs"
                    onClick={(ev) => {
                      ev.stopPropagation();
                      handleToggleContainerStatus(c.id);
                    }}
                  >
                    {c.status === 'cooldown' ? 'Wake' : 'Cycle'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* CENTER COLUMN: One Mind Orchestrator & Live Mission Pipeline */}
        <div className="mc-glass mc-panel">
          <div className="mc-panel-header">
            <span className="mc-panel-title">One Mind Orchestrator</span>
            <span className="mc-badge mc-badge-cyan">Auto-Routing Enabled</span>
          </div>

          <form className="mc-glass-subtle mc-launcher" onSubmit={handleLaunchMission}>
            <div className="mc-mode-pills">
              {(['discovery', 'software', 'hybrid'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`mc-mode-pill ${newMissionMode === mode ? 'active' : ''}`}
                  onClick={() => setNewMissionMode(mode)}
                >
                  {mode === 'discovery'
                    ? 'Discovery Engine'
                    : mode === 'software'
                      ? 'Software Swarm'
                      : 'Hybrid Prototype'}
                </button>
              ))}
            </div>
            <div className="mc-launcher-row">
              <input
                type="text"
                className="mc-input"
                placeholder="Give the One Mind a mission, research question, or build goal…"
                value={newMissionTitle}
                onChange={(e) => setNewMissionTitle(e.target.value)}
              />
              <button type="submit" className="mc-btn mc-btn-primary">
                Launch Mission
              </button>
            </div>
          </form>

          {activeMission && (
            <div className="mc-glass-subtle mc-panel">
              <div className="mc-panel-header">
                <div>
                  <div className="mc-container-name">{activeMission.title}</div>
                  <div className="mc-container-model">
                    Confidence {activeMission.confidencePct}% · Mode: {activeMission.mode}
                  </div>
                </div>
                <button
                  type="button"
                  className="mc-btn mc-btn-primary mc-btn-xs"
                  onClick={handleAdvanceStage}
                >
                  Advance Stage →
                </button>
              </div>

              <div className="mc-pipeline">
                {activeMission.stages.map((st, idx) => (
                  <div key={st.id} className={`mc-stage-node ${st.status}`}>
                    <span className="mc-stage-index">Stage {idx + 1}</span>
                    <span className="mc-stage-name">{st.label}</span>
                    <span className="mc-stage-owner">{st.owner}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="mc-panel-header">
            <span className="mc-panel-title">Live Routing &amp; Telemetry Feed</span>
            <span className="mc-badge mc-badge-violet">
              {events.length + messages.length} events
            </span>
          </div>

          <div className="mc-feed">
            {events.map((ev) => (
              <div key={ev.id} className="mc-glass-subtle mc-feed-item">
                <div className="mc-feed-meta">
                  <strong>{ev.actor}</strong>
                  <span>{ev.time}</span>
                </div>
                <div className="mc-feed-body">{ev.text}</div>
              </div>
            ))}
          </div>
        </div>

        {/* RIGHT COLUMN: Scoped Laptop Tools & Evidence Board */}
        <div className="mc-glass mc-panel mc-col-right">
          <div className="mc-panel-header">
            <span className="mc-panel-title">Scoped Laptop Tools</span>
            <span className="mc-badge mc-badge-emerald">Read: Auto</span>
          </div>

          <div className="mc-container-list">
            {approvals.map((apr) => (
              <div key={apr.id} className="mc-glass-subtle mc-approval-card">
                <div className="mc-container-top">
                  <span className="mc-container-name">{apr.tool}</span>
                  <span
                    className={`mc-badge ${
                      apr.status === 'pending'
                        ? 'mc-badge-amber'
                        : apr.status === 'approved'
                          ? 'mc-badge-emerald'
                          : 'mc-badge-rose'
                    }`}
                  >
                    {apr.status}
                  </span>
                </div>
                <div className="mc-code-chip">{apr.target}</div>
                <div className="mc-feed-body">{apr.reason}</div>
                {apr.status === 'pending' && (
                  <div className="mc-approval-actions">
                    <button
                      type="button"
                      className="mc-btn mc-btn-success mc-btn-xs"
                      onClick={() => handleApproval(apr.id, 'approved')}
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      className="mc-btn mc-btn-danger mc-btn-xs"
                      onClick={() => handleApproval(apr.id, 'rejected')}
                    >
                      Reject
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>

          <div className="mc-panel-header">
            <span className="mc-panel-title">Discovery Evidence</span>
            <span className="mc-badge mc-badge-cyan">{evidence.length} verified</span>
          </div>

          <div className="mc-container-list">
            {evidence.map((ev) => (
              <div key={ev.id} className="mc-glass-subtle mc-feed-item">
                <div className="mc-feed-meta">
                  <span
                    className={`mc-badge ${
                      ev.stance === 'supporting' ? 'mc-badge-emerald' : 'mc-badge-rose'
                    }`}
                  >
                    {ev.stance} · {Math.round(ev.confidence * 100)}%
                  </span>
                  <span>{ev.source}</span>
                </div>
                <div className="mc-feed-body">{ev.claim}</div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
