import { useMemo, useState } from 'react';
import type { BoardMessage, TaskRecord, WorkerProfile } from '@self-engine/protocol';
import '../styles/mission-control.css';

type SeatStatus = 'ready' | 'busy' | 'cooldown' | 'needs_login';
type SeatProvider = 'Gemini' | 'Claude' | 'ChatGPT' | 'Perplexity' | 'NotebookLM' | 'Grok';
type SeatSource = 'web' | 'cli' | 'remote';
type StepStatus = 'done' | 'running' | 'pending';

interface ArmySeat {
  id: string;
  name: string;
  provider: SeatProvider;
  url: string;
  department: string;
  persona: string;
  tags: string[];
  source: SeatSource;
  status: SeatStatus;
  stagedOverlay: string;
  livePreview: string;
}

interface PlanStep {
  id: string;
  label: string;
  seatId: string;
  seatName: string;
  persona: string;
  status: StepStatus;
  progress: number;
  streamedResult: string;
}

interface MissionRun {
  id: string;
  goal: string;
  kind: 'discovery' | 'build';
  steps: PlanStep[];
  summary: string;
  evidence: Array<{ id: string; claim: string; source: string; confidence: number }>;
  contradictions: string[];
  savedToKb?: boolean;
}

interface NeedsYouItem {
  id: string;
  kind: 'login' | 'tool' | 'bot_check' | 'escalation';
  icon: string;
  label: string;
  code?: string;
  seatId?: string;
}

interface MissionControlTabProps {
  workers: WorkerProfile[];
  tasks: TaskRecord[];
  messages: BoardMessage[];
  onNotify: (kind: 'info' | 'error', text: string) => void;
}

const PROVIDER_URLS: Record<SeatProvider, string> = {
  Gemini: 'gemini.google.com',
  Claude: 'claude.ai',
  ChatGPT: 'chatgpt.com',
  Perplexity: 'perplexity.ai',
  NotebookLM: 'notebooklm.google.com',
  Grok: 'grok.com'
};

const INITIAL_SEATS: ArmySeat[] = [
  {
    id: 'seat-gemini-1',
    name: 'Gemini #1',
    provider: 'Gemini',
    url: 'gemini.google.com',
    department: 'Research & Discovery',
    persona: 'Researcher',
    tags: ['Deep Research', '2M Context'],
    source: 'web',
    status: 'busy',
    stagedOverlay: 'Staged as Researcher: map primary sources & benchmarks',
    livePreview:
      'Compiled 14 benchmarks comparing Electron isolated webview partitions (~1.1 GB for 5 seats) vs Dockerized browsers (~4.2 GB). Flagging memory ceiling & OAuth session persistence findings…'
  },
  {
    id: 'seat-perplexity-1',
    name: 'Perplexity #1',
    provider: 'Perplexity',
    url: 'perplexity.ai',
    department: 'Research & Discovery',
    persona: 'Fact-Checker',
    tags: ['Live Citations', 'Web'],
    source: 'web',
    status: 'busy',
    stagedOverlay: 'Staged as Fact-Checker: cross-check claim #2 & #3',
    livePreview:
      'Cross-checking Electron `persist:container-<id>` isolation specs and Cognito PKCE token limits against 2026 release notes… 3/4 citations verified.'
  },
  {
    id: 'seat-notebooklm-1',
    name: 'NotebookLM #1',
    provider: 'NotebookLM',
    url: 'notebooklm.google.com',
    department: 'Research & Discovery',
    persona: 'Archivist',
    tags: ['PDFs & Notes', 'Study'],
    source: 'web',
    status: 'ready',
    stagedOverlay: 'Idle · Ready to ground local PDFs & workspace notes',
    livePreview:
      'Indexed 9 local architecture notes & PDF transcripts. Ready to synthesize citations on demand.'
  },
  {
    id: 'seat-claude-1',
    name: 'Claude #1',
    provider: 'Claude',
    url: 'claude.ai',
    department: 'Engineering',
    persona: 'Architect',
    tags: ['Best for Code', 'Specs'],
    source: 'web',
    status: 'busy',
    stagedOverlay: 'Staged as Architect: draft prototype spec & IPC contract',
    livePreview:
      'Drafting IPC contract for `ContainerManager` + `SmartBridge` with zero-bypass login pause hooks and scoped `ToolBridge` approval payloads…'
  },
  {
    id: 'seat-chatgpt-2',
    name: 'ChatGPT #2',
    provider: 'ChatGPT',
    url: 'chatgpt.com',
    department: 'QA & Critique',
    persona: 'Skeptic',
    tags: ['Reasoning', 'Critique'],
    source: 'web',
    status: 'needs_login',
    stagedOverlay: 'Staged as Skeptic: verify claim #3 & edge cases',
    livePreview: 'Session paused — Google / OpenAI sign-in required in this isolated container.'
  }
];

const INITIAL_MISSION: MissionRun = {
  id: 'run-1',
  goal: 'Research multi-container Web AI orchestration and build a prototype spec',
  kind: 'discovery',
  steps: [
    {
      id: 'st-1',
      label: 'Explore',
      seatId: 'seat-gemini-1',
      seatName: 'Gemini #1',
      persona: 'Researcher',
      status: 'done',
      progress: 100,
      streamedResult:
        'Isolated Electron partitions keep 5+ logged-in Web AI sessions under 1.1 GB RAM with separate cookies and zero Docker overhead.'
    },
    {
      id: 'st-2',
      label: 'Cross-check',
      seatId: 'seat-perplexity-1',
      seatName: 'Perplexity #1',
      persona: 'Fact-Checker',
      status: 'running',
      progress: 72,
      streamedResult:
        'Verifying rate-limit recovery curves across Gemini, Claude, ChatGPT, and Perplexity web tiers…'
    },
    {
      id: 'st-3',
      label: 'Build spec',
      seatId: 'seat-claude-1',
      seatName: 'Claude #1',
      persona: 'Architect',
      status: 'running',
      progress: 54,
      streamedResult:
        'Writing clean IPC schema for SmartBridge prompt staging, CEO approval queue, and Results Drawer handoff…'
    },
    {
      id: 'st-4',
      label: 'Critique',
      seatId: 'seat-chatgpt-2',
      seatName: 'ChatGPT #2',
      persona: 'Skeptic',
      status: 'pending',
      progress: 0,
      streamedResult: ''
    }
  ],
  summary:
    'A single-window Mission Control backed by isolated Electron session partitions gives each Web AI account its own persistent login while the One Mind routes tasks by live capability and cooldown state. Scoped laptop tools auto-run reads and gate writes/shell commands behind 1-click CEO approval.',
  evidence: [
    {
      id: 'ev-1',
      claim: 'Electron persist:container-<id> partitions isolate Google/AI cookies per seat at ~1/4 the RAM of browser containers.',
      source: 'Gemini #1 · Benchmark #4',
      confidence: 0.94
    },
    {
      id: 'ev-2',
      claim: 'Hybrid Smart Bridge preserves ToS compliance by pausing cleanly for user action on login or bot checks.',
      source: 'Claude #1 · Architecture Audit',
      confidence: 0.97
    },
    {
      id: 'ev-3',
      claim: 'Automatic cooldown failover prevents burst rate limits from stalling multi-step discovery pipelines.',
      source: 'Perplexity #1 · Live Citation Check',
      confidence: 0.91
    }
  ],
  contradictions: [
    'Perplexity free tier rate-limits burst parallel queries after ~12 req/min — One Mind should stagger citations or fail over to Gemini Deep Research.'
  ]
};

const INITIAL_NEEDS_YOU: NeedsYouItem[] = [
  {
    id: 'need-login-chatgpt',
    kind: 'login',
    icon: '🔐',
    label: 'ChatGPT #2 needs login',
    seatId: 'seat-chatgpt-2'
  },
  {
    id: 'need-tool-test',
    kind: 'tool',
    icon: '🛠',
    label: 'Run in ~/Documents/Self Engine?',
    code: 'npm test'
  }
];

function orbClass(provider: SeatProvider): string {
  return `mc-tile-orb mc-orb-${provider.toLowerCase()}`;
}

export function MissionControlTab({
  workers,
  tasks,
  onNotify
}: MissionControlTabProps) {
  const [seats, setSeats] = useState<ArmySeat[]>(INITIAL_SEATS);
  const [mission, setMission] = useState<MissionRun>(INITIAL_MISSION);
  const [needsYou, setNeedsYou] = useState<NeedsYouItem[]>(INITIAL_NEEDS_YOU);

  const [goalInput, setGoalInput] = useState('');
  const [stageMode, setStageMode] = useState<'grid' | 'focus'>('grid');
  const [focusedSeatId, setFocusedSeatId] = useState<string>(INITIAL_SEATS[0].id);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [showAddSeat, setShowAddSeat] = useState(false);

  const [newSeatName, setNewSeatName] = useState('');
  const [newSeatProvider, setNewSeatProvider] = useState<SeatProvider>('Gemini');
  const [newSeatDept, setNewSeatDept] = useState('Research & Discovery');
  const [newSeatPersona, setNewSeatPersona] = useState('Researcher');

  // Merge any connected Hub workers cleanly into the Army rail
  const allSeats = useMemo<ArmySeat[]>(() => {
    const remoteSeats: ArmySeat[] = workers.map((w) => ({
      id: `hub-${w.id}`,
      name: w.name,
      provider: w.provider.toLowerCase().includes('claude')
        ? 'Claude'
        : w.provider.toLowerCase().includes('openai')
          ? 'ChatGPT'
          : 'Gemini',
      url: w.deviceId || 'remote-worker',
      department: w.department || 'Remote Hub',
      persona: w.roles[0] || 'Worker',
      tags: [w.tier, w.provider],
      source: w.provider === 'web-relay' ? 'web' : 'cli',
      status:
        w.status === 'busy'
          ? 'busy'
          : w.status === 'cooldown'
            ? 'cooldown'
            : w.status === 'quarantined' || w.status === 'offline'
              ? 'needs_login'
              : 'ready',
      stagedOverlay: w.activeTaskId ? `Active Hub task: ${w.activeTaskId}` : 'Connected to Hub · Ready',
      livePreview: `Remote ${w.provider} worker (${w.model}) online via Hub.`
    }));
    return [...seats, ...remoteSeats];
  }, [seats, workers]);

  const seatsByDepartment = useMemo(() => {
    const map = new Map<string, ArmySeat[]>();
    for (const s of allSeats) {
      const list = map.get(s.department) ?? [];
      list.push(s);
      map.set(s.department, list);
    }
    return Array.from(map.entries());
  }, [allSeats]);

  const stageSeats = useMemo(() => seats.slice(0, 4), [seats]);
  const focusedSeat = useMemo(
    () => allSeats.find((s) => s.id === focusedSeatId) ?? seats[0],
    [allSeats, focusedSeatId, seats]
  );

  const isElectron =
    typeof window !== 'undefined' && 'selfEngineDesktop' in window;

  const missionFinished = mission.steps.every((s) => s.status === 'done');

  const focusContainer = (seatId: string) => {
    setFocusedSeatId(seatId);
    setStageMode('focus');
  };

  const handleRunGoal = (
    e: React.FormEvent,
    overrideGoal?: string,
    kind: 'discovery' | 'build' = 'discovery'
  ) => {
    e.preventDefault();
    const text = (overrideGoal ?? goalInput).trim();
    if (!text) return;

    const readyPool = seats.filter((s) => s.status !== 'needs_login' && s.status !== 'cooldown');
    const pick = (i: number) => readyPool[i % Math.max(1, readyPool.length)] ?? seats[0];

    const stepDefs =
      kind === 'build'
        ? [
            { label: 'Architecture', persona: 'Architect' },
            { label: 'Implement UI', persona: 'Builder' },
            { label: 'Wire Bridge', persona: 'Engineer' },
            { label: 'Verify & Test', persona: 'QA Skeptic' }
          ]
        : [
            { label: 'Explore', persona: 'Researcher' },
            { label: 'Cross-check', persona: 'Fact-Checker' },
            { label: 'Build spec', persona: 'Architect' },
            { label: 'Critique', persona: 'Skeptic' }
          ];

    const nextSteps: PlanStep[] = stepDefs.map((def, idx) => {
      const chosen = pick(idx);
      return {
        id: `step-${Date.now()}-${idx}`,
        label: def.label,
        seatId: chosen.id,
        seatName: chosen.name,
        persona: def.persona,
        status: idx === 0 ? 'running' : 'pending',
        progress: idx === 0 ? 45 : 0,
        streamedResult:
          idx === 0
            ? `One Mind staged ${chosen.name} as ${def.persona} for "${text}"…`
            : ''
      };
    });

    setSeats((prev) =>
      prev.map((s) => {
        const assigned = nextSteps.find((st) => st.seatId === s.id);
        if (!assigned) return s;
        return {
          ...s,
          status: assigned.status === 'running' ? 'busy' : s.status,
          stagedOverlay: `Staged as ${assigned.persona}: ${assigned.label} — ${text.slice(0, 42)}`
        };
      })
    );

    setMission({
      id: `run-${Date.now()}`,
      goal: text,
      kind,
      steps: nextSteps,
      summary: `One Mind orchestrated ${stepDefs.length} specialized containers across ${kind === 'build' ? 'Engineering & QA' : 'Research, Fact-Checking & Architecture'} for "${text}".`,
      evidence: [
        {
          id: `ev-${Date.now()}-1`,
          claim: `Primary synthesis completed by ${nextSteps[0].seatName} (${nextSteps[0].persona}) with full citation grounding.`,
          source: `${nextSteps[0].seatName} · Stage 1`,
          confidence: 0.93
        },
        {
          id: `ev-${Date.now()}-2`,
          claim: `Architecture & risk review validated by ${nextSteps[2].seatName} with zero blocking conflicts.`,
          source: `${nextSteps[2].seatName} · Stage 3`,
          confidence: 0.9
        }
      ],
      contradictions: [
        'One minor scope tension detected between speed-to-prototype and full multi-device sync — flagged for CEO preference.'
      ]
    });

    if (!overrideGoal) setGoalInput('');
    onNotify('info', `One Mind started plan: ${text}`);
  };

  const handleAdvancePlan = () => {
    setMission((prev) => {
      const nextSteps = prev.steps.map((s) => ({ ...s }));
      const runningIdx = nextSteps.findIndex((s) => s.status === 'running');
      const pendingIdx = nextSteps.findIndex((s) => s.status === 'pending');

      if (runningIdx !== -1) {
        nextSteps[runningIdx] = {
          ...nextSteps[runningIdx],
          status: 'done',
          progress: 100,
          streamedResult:
            nextSteps[runningIdx].streamedResult ||
            `Completed ${nextSteps[runningIdx].label} via ${nextSteps[runningIdx].seatName}.`
        };
        if (pendingIdx !== -1) {
          nextSteps[pendingIdx] = {
            ...nextSteps[pendingIdx],
            status: 'running',
            progress: 58,
            streamedResult: `Streaming ${nextSteps[pendingIdx].label} from ${nextSteps[pendingIdx].seatName} (${nextSteps[pendingIdx].persona})…`
          };
        }
      } else if (pendingIdx !== -1) {
        nextSteps[pendingIdx] = {
          ...nextSteps[pendingIdx],
          status: 'running',
          progress: 60,
          streamedResult: `Streaming ${nextSteps[pendingIdx].label} from ${nextSteps[pendingIdx].seatName}…`
        };
      }

      const allDone = nextSteps.every((s) => s.status === 'done');
      if (allDone) {
        window.setTimeout(() => setDrawerOpen(true), 120);
      }

      return { ...prev, steps: nextSteps };
    });
  };

  const handleResolveNeed = (item: NeedsYouItem, approved: boolean) => {
    setNeedsYou((prev) => prev.filter((n) => n.id !== item.id));
    if (item.kind === 'login' && item.seatId) {
      setSeats((prev) =>
        prev.map((s) =>
          s.id === item.seatId
            ? {
                ...s,
                status: 'ready',
                livePreview: 'Session authenticated — ready for One Mind critique tasks.'
              }
            : s
        )
      );
      setFocusedSeatId(item.seatId);
      onNotify('info', `Authenticated ${item.label.replace(' needs login', '')}`);
      return;
    }
    onNotify(
      approved ? 'info' : 'error',
      `${approved ? 'Approved' : 'Declined'}: ${item.code ? `${item.code} ` : ''}${item.label}`
    );
  };

  const handleAddSeat = (e: React.FormEvent) => {
    e.preventDefault();
    const count = seats.filter((s) => s.provider === newSeatProvider).length + 1;
    const name = newSeatName.trim() || `${newSeatProvider} #${count}`;
    const created: ArmySeat = {
      id: `seat-${Date.now()}`,
      name,
      provider: newSeatProvider,
      url: PROVIDER_URLS[newSeatProvider],
      department: newSeatDept,
      persona: newSeatPersona.trim() || 'Specialist',
      tags: ['Isolated Seat', newSeatProvider],
      source: 'web',
      status: 'ready',
      stagedOverlay: `Mounted isolated partition · Ready as ${newSeatPersona.trim() || 'Specialist'}`,
      livePreview: `Fresh isolated session (${PROVIDER_URLS[newSeatProvider]}) ready to sign in or receive staged tasks.`
    };
    setSeats((prev) => [...prev, created]);
    setFocusedSeatId(created.id);
    setNewSeatName('');
    setShowAddSeat(false);
    onNotify('info', `Added seat "${name}" to ${newSeatDept}`);
  };

  const handleHandoffToBuild = (e: React.MouseEvent) => {
    setDrawerOpen(false);
    handleRunGoal(
      e as unknown as React.FormEvent,
      `Build working prototype from: ${mission.goal}`,
      'build'
    );
  };

  const handleSaveToKb = () => {
    setMission((prev) => ({ ...prev, savedToKb: true }));
    onNotify('info', 'Saved Discovery Report & Evidence to local knowledge base');
  };

  return (
    <div className="mc-deck-shell" aria-label="Mission Control">
      {/* Main 3-Column Flight Deck */}
      <div className="mc-flight-grid">
        {/* 1. ARMY (Left Rail) */}
        <aside className="mc-clay-pane" aria-label="Army roster">
          <div className="mc-pane-head">
            <span className="mc-pane-kicker">Army</span>
            <span className="mc-pill mc-pill-sage">
              {allSeats.filter((s) => s.status === 'ready' || s.status === 'busy').length}/{allSeats.length} live
            </span>
          </div>

          <div className="mc-pane-body">
            {seatsByDepartment.map(([dept, deptSeats]) => (
              <div key={dept} className="mc-dept-group">
                <div className="mc-dept-label">
                  <span>{dept}</span>
                  <span>{deptSeats.length}</span>
                </div>

                {deptSeats.map((seat) => (
                  <button
                    key={seat.id}
                    type="button"
                    className={`mc-seat-row ${focusedSeat?.id === seat.id ? 'active' : ''}`}
                    onClick={() => focusContainer(seat.id)}
                  >
                    <div className="mc-seat-top">
                      <div className="mc-seat-ident">
                        <span className={`mc-dot mc-dot-${seat.status}`} title={seat.status} />
                        <span className="mc-seat-name">{seat.name}</span>
                      </div>
                      <span className="mc-seat-kind">{seat.source}</span>
                    </div>

                    <div className="mc-seat-persona">
                      <span>{seat.status === 'cooldown' ? 'cooldown' : seat.persona}</span>
                      {seat.status === 'needs_login' && (
                        <span style={{ color: 'var(--clay-rose)', fontWeight: 700 }}>login</span>
                      )}
                    </div>

                    <div className="mc-seat-tags">
                      {seat.tags.map((tag) => (
                        <span key={tag} className="mc-mini-tag">
                          {tag}
                        </span>
                      ))}
                    </div>
                  </button>
                ))}
              </div>
            ))}

            {showAddSeat && (
              <form className="mc-add-seat-box" onSubmit={handleAddSeat}>
                <input
                  type="text"
                  className="mc-clay-input"
                  placeholder="Seat name (e.g. Gemini #2)"
                  value={newSeatName}
                  onChange={(e) => setNewSeatName(e.target.value)}
                />
                <select
                  className="mc-clay-input"
                  value={newSeatProvider}
                  onChange={(e) => setNewSeatProvider(e.target.value as SeatProvider)}
                >
                  <option value="Gemini">Gemini</option>
                  <option value="Claude">Claude</option>
                  <option value="ChatGPT">ChatGPT</option>
                  <option value="Perplexity">Perplexity</option>
                  <option value="NotebookLM">NotebookLM</option>
                  <option value="Grok">Grok</option>
                </select>
                <select
                  className="mc-clay-input"
                  value={newSeatDept}
                  onChange={(e) => setNewSeatDept(e.target.value)}
                >
                  <option value="Research & Discovery">Research &amp; Discovery</option>
                  <option value="Engineering">Engineering</option>
                  <option value="QA & Critique">QA &amp; Critique</option>
                </select>
                <input
                  type="text"
                  className="mc-clay-input"
                  placeholder="Persona (e.g. Researcher)"
                  value={newSeatPersona}
                  onChange={(e) => setNewSeatPersona(e.target.value)}
                />
                <div style={{ display: 'flex', gap: 6 }}>
                  <button type="submit" className="mc-clay-btn mc-clay-btn-accent mc-clay-btn-sm" style={{ flex: 1 }}>
                    Mount seat
                  </button>
                  <button
                    type="button"
                    className="mc-clay-btn mc-clay-btn-sm"
                    onClick={() => setShowAddSeat(false)}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </div>

          <div className="mc-pane-foot">
            <button
              type="button"
              className="mc-clay-btn"
              style={{ width: '100%' }}
              onClick={() => setShowAddSeat((v) => !v)}
            >
              + Add seat
            </button>
          </div>
        </aside>

        {/* 2. ONE MIND (Center) */}
        <section className="mc-clay-pane" aria-label="One Mind">
          <div className="mc-pane-head">
            <span className="mc-pane-kicker">One Mind</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {tasks.length > 0 && (
                <span className="mc-pill mc-pill-lavender">{tasks.length} hub tasks</span>
              )}
              <button
                type="button"
                className="mc-clay-btn mc-clay-btn-sm"
                onClick={() => setDrawerOpen(true)}
              >
                Results drawer
              </button>
            </div>
          </div>

          <div className="mc-pane-body">
            {/* Single command bar — the only place you type */}
            <form className="mc-prompt-shell" onSubmit={(e) => handleRunGoal(e)}>
              <div className="mc-prompt-line">
                <span className="mc-prompt-chevron">&gt;</span>
                <input
                  type="text"
                  className="mc-prompt-input"
                  placeholder='Give the One Mind a goal — e.g. "Research X and build a prototype"'
                  value={goalInput}
                  onChange={(e) => setGoalInput(e.target.value)}
                />
                <button type="submit" className="mc-clay-btn mc-clay-btn-accent mc-clay-btn-sm">
                  Dispatch
                </button>
              </div>

              <div className="mc-prompt-bar">
                <div className="mc-prompt-hints">
                  <button
                    type="button"
                    className="mc-hint-chip"
                    onClick={() => setGoalInput('Compare local AI agent runtimes and build a benchmark')}
                  >
                    Research + Benchmark
                  </button>
                  <button
                    type="button"
                    className="mc-hint-chip"
                    onClick={() => setGoalInput('Digest my project notes and draft a v2.1 roadmap')}
                  >
                    Study &amp; Synthesize
                  </button>
                </div>
                <span style={{ fontSize: 11, color: 'var(--clay-text-muted)' }}>
                  Auto-picks best seat &amp; persona
                </span>
              </div>
            </form>

            {/* Live Plan & Streaming Results */}
            <div className="mc-goal-card">
              <div className="mc-goal-header">
                <div>
                  <div className="mc-goal-quote">“{mission.goal}”</div>
                  <div className="mc-goal-sub">
                    Plan · {mission.steps.filter((s) => s.status === 'done').length}/{mission.steps.length} steps complete
                  </div>
                </div>
                <span className={`mc-pill ${missionFinished ? 'mc-pill-sage' : 'mc-pill-sky'}`}>
                  {missionFinished ? 'Complete' : 'Running'}
                </span>
              </div>

              <div className="mc-plan-tree">
                {mission.steps.map((step, idx) => {
                  const isLast = idx === mission.steps.length - 1;
                  const icon = step.status === 'done' ? '✓' : step.status === 'running' ? '⟳' : '…';
                  return (
                    <div key={step.id} className={`mc-plan-step ${step.status}`}>
                      <div className="mc-plan-row">
                        <div className="mc-plan-left">
                          <span className="mc-tree-branch">{isLast ? '└' : '├'}</span>
                          <span className="mc-step-title">{step.label}</span>
                          <span className="mc-step-arrow">→</span>
                          <button
                            type="button"
                            className="mc-step-seat"
                            onClick={() => focusContainer(step.seatId)}
                            title="Focus this container on Live Stage"
                          >
                            {step.seatName}
                          </button>
                          <span className="mc-mini-tag">{step.persona}</span>
                        </div>
                        <span className={`mc-step-status-icon ${step.status}`}>{icon}</span>
                      </div>

                      <div className="mc-step-progress">
                        <div
                          className="mc-step-progress-fill"
                          style={{ width: `${step.progress}%` }}
                        />
                      </div>

                      {step.streamedResult && (
                        <div className="mc-step-stream">{step.streamedResult}</div>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="mc-plan-actions">
                <button
                  type="button"
                  className="mc-clay-btn mc-clay-btn-sm"
                  disabled={missionFinished}
                  onClick={handleAdvancePlan}
                >
                  {missionFinished ? 'All steps finished ✓' : 'Step forward ⟳'}
                </button>
                <button
                  type="button"
                  className="mc-clay-btn mc-clay-btn-accent mc-clay-btn-sm"
                  onClick={() => setDrawerOpen(true)}
                >
                  Open Discovery Report →
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* 3. LIVE STAGE (Right) */}
        <section className="mc-clay-pane mc-stage-pane" aria-label="Live Stage">
          <div className="mc-pane-head">
            <span className="mc-pane-kicker">Live Stage</span>
            <div className="mc-segmented" role="group" aria-label="Stage layout">
              <button
                type="button"
                className={`mc-seg-btn ${stageMode === 'grid' ? 'active' : ''}`}
                onClick={() => setStageMode('grid')}
              >
                Grid
              </button>
              <button
                type="button"
                className={`mc-seg-btn ${stageMode === 'focus' ? 'active' : ''}`}
                onClick={() => setStageMode('focus')}
              >
                Focus
              </button>
            </div>
          </div>

          <div className="mc-pane-body">
            {stageMode === 'grid' ? (
              <div className="mc-stage-grid">
                {stageSeats.map((seat) => (
                  <div
                    key={seat.id}
                    className="mc-stage-tile"
                    onClick={() => focusContainer(seat.id)}
                  >
                    <div className="mc-tile-chrome">
                      <div className="mc-tile-brand">
                        <span className={orbClass(seat.provider)}>
                          {seat.provider.slice(0, 1)}
                        </span>
                        <div>
                          <div className="mc-tile-title">{seat.name}</div>
                          <div className="mc-tile-url">{seat.url}</div>
                        </div>
                      </div>
                      <span className={`mc-dot mc-dot-${seat.status}`} />
                    </div>

                    <div className="mc-tile-viewport">
                      <div className="mc-stage-overlay">
                        <strong>One Mind:</strong> {seat.stagedOverlay}
                      </div>

                      {isElectron ? (
                        <webview
                          className="mc-live-webview"
                          src={`https://${seat.url}`}
                          partition={`persist:container-${seat.id}`}
                          allowpopups
                        />
                      ) : seat.status === 'needs_login' ? (
                        <div className="mc-tile-login-gate">
                          <span>🔐 Sign-in paused cleanly inside isolated partition.</span>
                          <button
                            type="button"
                            className="mc-clay-btn mc-clay-btn-sm"
                            onClick={(ev) => {
                              ev.stopPropagation();
                              const item = needsYou.find((n) => n.seatId === seat.id);
                              if (item) {
                                handleResolveNeed(item, true);
                              } else {
                                setSeats((prev) =>
                                  prev.map((s) =>
                                    s.id === seat.id ? { ...s, status: 'ready' } : s
                                  )
                                );
                              }
                            }}
                          >
                            Complete login
                          </button>
                        </div>
                      ) : (
                        <div className="mc-tile-output">{seat.livePreview}</div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="mc-stage-focus">
                {focusedSeat && (
                  <div className="mc-stage-tile focused">
                    <div className="mc-tile-chrome">
                      <div className="mc-tile-brand">
                        <span className={orbClass(focusedSeat.provider)}>
                          {focusedSeat.provider.slice(0, 1)}
                        </span>
                        <div>
                          <div className="mc-tile-title">
                            {focusedSeat.name} · {focusedSeat.persona}
                          </div>
                          <div className="mc-tile-url">
                            persist:container-{focusedSeat.id} · {focusedSeat.url}
                          </div>
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span className={`mc-dot mc-dot-${focusedSeat.status}`} />
                        <button
                          type="button"
                          className="mc-clay-btn mc-clay-btn-sm"
                          onClick={() => setStageMode('grid')}
                        >
                          Back to Grid
                        </button>
                      </div>
                    </div>

                    <div className="mc-tile-viewport">
                      <div className="mc-stage-overlay">
                        <strong>One Mind Overlay:</strong> {focusedSeat.stagedOverlay}
                      </div>

                      {isElectron ? (
                        <webview
                          className="mc-live-webview"
                          src={`https://${focusedSeat.url}`}
                          partition={`persist:container-${focusedSeat.id}`}
                          allowpopups
                        />
                      ) : (
                        <div className="mc-tile-output" style={{ fontSize: 13 }}>
                          {focusedSeat.livePreview}
                        </div>
                      )}

                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                        <span className="mc-pill">{focusedSeat.department}</span>
                        <div style={{ display: 'flex', gap: 6 }}>
                          {focusedSeat.tags.map((t) => (
                            <span key={t} className="mc-mini-tag">
                              {t}
                            </span>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
      </div>

      {/* 4. NEEDS YOU (Pinned Bottom Interruption Bar) */}
      <footer className="mc-needs-bar" aria-label="Needs You action bar">
        <span className={`mc-needs-label ${needsYou.length === 0 ? 'clear' : ''}`}>
          {needsYou.length > 0 ? `NEEDS YOU (${needsYou.length})` : 'ALL CLEAR ✓'}
        </span>

        <div className="mc-needs-items">
          {needsYou.length === 0 ? (
            <span style={{ fontSize: 12, color: 'var(--clay-text-muted)' }}>
              No logins, bot checks, or laptop tool approvals waiting on you.
            </span>
          ) : (
            needsYou.map((item) => (
              <div key={item.id} className="mc-needs-chip">
                <span>{item.icon}</span>
                <span>{item.label}</span>
                {item.code && <code>{item.code}</code>}
                <div className="mc-needs-actions">
                  {item.kind === 'login' ? (
                    <button
                      type="button"
                      className="mc-clay-btn mc-clay-btn-accent mc-clay-btn-sm"
                      onClick={() => handleResolveNeed(item, true)}
                    >
                      Open
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="mc-clay-btn mc-clay-btn-sage mc-clay-btn-sm"
                        title="Approve"
                        onClick={() => handleResolveNeed(item, true)}
                      >
                        ✓
                      </button>
                      <button
                        type="button"
                        className="mc-clay-btn mc-clay-btn-rose mc-clay-btn-sm"
                        title="Reject"
                        onClick={() => handleResolveNeed(item, false)}
                      >
                        ✗
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </footer>

      {/* 5. RESULTS DRAWER (Slides in from right) */}
      {drawerOpen && (
        <div
          className="mc-drawer-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Mission Results Drawer"
          onClick={() => setDrawerOpen(false)}
        >
          <div className="mc-drawer" onClick={(e) => e.stopPropagation()}>
            <div className="mc-drawer-head">
              <div>
                <div className="mc-pane-kicker">Results Drawer</div>
                <div style={{ fontSize: 15, fontWeight: 700, marginTop: 4 }}>
                  {mission.goal}
                </div>
              </div>
              <button
                type="button"
                className="mc-clay-btn mc-clay-btn-sm"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close results drawer"
              >
                ✕
              </button>
            </div>

            <div className="mc-drawer-body">
              <div className="mc-drawer-section">
                <span className="mc-drawer-section-title">Discovery Report</span>
                <div className="mc-report-card">{mission.summary}</div>
              </div>

              <div className="mc-drawer-section">
                <span className="mc-drawer-section-title">
                  Verified Evidence ({mission.evidence.length})
                </span>
                {mission.evidence.map((ev) => (
                  <div key={ev.id} className="mc-evidence-item">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <span className="mc-pill mc-pill-sage">
                        {Math.round(ev.confidence * 100)}% confidence
                      </span>
                      <span style={{ fontSize: 11, color: 'var(--clay-text-muted)' }}>
                        {ev.source}
                      </span>
                    </div>
                    <div style={{ fontSize: 12.5, lineHeight: 1.5, color: 'var(--clay-text)' }}>
                      {ev.claim}
                    </div>
                  </div>
                ))}
              </div>

              <div className="mc-drawer-section">
                <span className="mc-drawer-section-title">
                  Contradictions Found ({mission.contradictions.length})
                </span>
                {mission.contradictions.map((c, idx) => (
                  <div key={idx} className="mc-contradiction-item">
                    ⚠ {c}
                  </div>
                ))}
              </div>
            </div>

            <div className="mc-drawer-foot">
              <button
                type="button"
                className="mc-clay-btn mc-clay-btn-accent"
                onClick={handleHandoffToBuild}
              >
                Hand off to Army to build
              </button>
              <button
                type="button"
                className="mc-clay-btn"
                onClick={handleSaveToKb}
              >
                {mission.savedToKb ? 'Saved to knowledge base ✓' : 'Save to knowledge base'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
