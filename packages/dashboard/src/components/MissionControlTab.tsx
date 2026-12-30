import { useCallback, useEffect, useMemo, useState } from 'react';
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
  capabilities: string[];
  source: SeatSource;
  status: SeatStatus;
  assignedRole: string | null;
  assignedStepId: string | null;
  stagedOverlay: string;
  livePreview: string;
}

interface PlanStep {
  id: string;
  label: string;
  requiredCapability: string;
  role: string;
  seatId: string | null;
  seatName: string | null;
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

const PROVIDER_CAPABILITIES: Record<SeatProvider, string[]> = {
  Gemini: ['Deep Research', '2M Context'],
  Claude: ['Best for Code', 'Specs'],
  ChatGPT: ['Reasoning', 'Critique'],
  Perplexity: ['Live Citations', 'Web'],
  NotebookLM: ['PDFs & Notes', 'Study'],
  Grok: ['Fast Web', 'Synthesis']
};

const INITIAL_SEATS: ArmySeat[] = [
  {
    id: 'seat-gemini-1',
    name: 'Gemini #1',
    provider: 'Gemini',
    url: 'gemini.google.com',
    capabilities: ['Deep Research', '2M Context'],
    source: 'web',
    status: 'ready',
    assignedRole: null,
    assignedStepId: null,
    stagedOverlay: 'In Pool · Waiting for One Mind',
    livePreview: 'Logged-in Gemini session ready. One Mind will assign a role when needed.'
  },
  {
    id: 'seat-perplexity-1',
    name: 'Perplexity #1',
    provider: 'Perplexity',
    url: 'perplexity.ai',
    capabilities: ['Live Citations', 'Web'],
    source: 'web',
    status: 'busy',
    assignedRole: 'Fact-Checker',
    assignedStepId: 'st-2',
    stagedOverlay: 'Staged as Fact-Checker: cross-check claims & sources',
    livePreview:
      'Cross-checking Electron `persist:container-<id>` isolation specs and Cognito PKCE token limits against 2026 release notes… 3/4 citations verified.'
  },
  {
    id: 'seat-notebooklm-1',
    name: 'NotebookLM #1',
    provider: 'NotebookLM',
    url: 'notebooklm.google.com',
    capabilities: ['PDFs & Notes', 'Study'],
    source: 'web',
    status: 'ready',
    assignedRole: null,
    assignedStepId: null,
    stagedOverlay: 'In Pool · Waiting for One Mind',
    livePreview:
      'Indexed 9 local architecture notes & PDF transcripts. Free in pool for the next assignment.'
  },
  {
    id: 'seat-claude-1',
    name: 'Claude #1',
    provider: 'Claude',
    url: 'claude.ai',
    capabilities: ['Best for Code', 'Specs'],
    source: 'web',
    status: 'ready',
    assignedRole: null,
    assignedStepId: null,
    stagedOverlay: 'In Pool · Waiting for One Mind',
    livePreview: 'Ready in pool. One Mind will pick Claude automatically for architecture or code.'
  },
  {
    id: 'seat-chatgpt-2',
    name: 'ChatGPT #2',
    provider: 'ChatGPT',
    url: 'chatgpt.com',
    capabilities: ['Reasoning', 'Critique'],
    source: 'web',
    status: 'needs_login',
    assignedRole: null,
    assignedStepId: null,
    stagedOverlay: 'Session paused · Sign in to join Available Pool',
    livePreview: 'Sign-in required in this isolated container before One Mind can assign it.'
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
      requiredCapability: 'Deep Research',
      role: 'Researcher',
      seatId: 'seat-gemini-1',
      seatName: 'Gemini #1',
      status: 'done',
      progress: 100,
      streamedResult:
        'Isolated Electron partitions keep 5+ logged-in Web AI sessions under 1.1 GB RAM with separate cookies and zero Docker overhead. (Gemini #1 returned to Available Pool.)'
    },
    {
      id: 'st-2',
      label: 'Cross-check',
      requiredCapability: 'Live Citations',
      role: 'Fact-Checker',
      seatId: 'seat-perplexity-1',
      seatName: 'Perplexity #1',
      status: 'running',
      progress: 72,
      streamedResult:
        'Verifying rate-limit recovery curves across Gemini, Claude, ChatGPT, and Perplexity web tiers…'
    },
    {
      id: 'st-3',
      label: 'Build spec',
      requiredCapability: 'Best for Code',
      role: 'Architect',
      seatId: null,
      seatName: null,
      status: 'pending',
      progress: 0,
      streamedResult: ''
    },
    {
      id: 'st-4',
      label: 'Critique',
      requiredCapability: 'Reasoning',
      role: 'Skeptic',
      seatId: null,
      seatName: null,
      status: 'pending',
      progress: 0,
      streamedResult: ''
    }
  ],
  summary:
    'A pool-first Mission Control backed by isolated Electron session partitions lets you add any number of AI accounts with zero upfront role assignment. The One Mind picks the highest-capability available seat right as each step starts, injects its temporary persona, and returns it to the pool once finished.',
  evidence: [
    {
      id: 'ev-1',
      claim: 'Electron persist:container-<id> partitions isolate Google/AI cookies per seat at ~1/4 the RAM of browser containers.',
      source: 'Gemini #1 · Released to Pool',
      confidence: 0.94
    },
    {
      id: 'ev-2',
      claim: 'Dynamic just-in-time seat assignment maximizes utilization and prevents idle locked accounts during multi-step runs.',
      source: 'One Mind Telemetry',
      confidence: 0.96
    },
    {
      id: 'ev-3',
      claim: 'Automatic cooldown failover prevents burst rate limits from stalling multi-step discovery pipelines.',
      source: 'Perplexity #1 · Live Check',
      confidence: 0.91
    }
  ],
  contradictions: [
    'Perplexity free tier rate-limits burst parallel queries after ~12 req/min — One Mind automatically falls back to Gemini or NotebookLM when Perplexity enters cooldown.'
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

function pickBestSeatForStep(
  pool: ArmySeat[],
  requiredCapability: string
): ArmySeat | null {
  const ready = pool.filter((s) => s.status === 'ready');
  if (ready.length === 0) return null;
  const exact = ready.find((s) =>
    s.capabilities.some((cap) => cap.toLowerCase() === requiredCapability.toLowerCase())
  );
  return exact ?? ready[0];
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
  const [focusedSeatId, setFocusedSeatId] = useState<string>(INITIAL_SEATS[1].id);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [showAddSeat, setShowAddSeat] = useState(false);
  const [autoRun, setAutoRun] = useState(false);
  const [editingStepId, setEditingStepId] = useState<string | null>(null);

  // Simplified pool-first Add Seat state (provider + optional label only)
  const [newSeatName, setNewSeatName] = useState('');
  const [newSeatProvider, setNewSeatProvider] = useState<SeatProvider>('Gemini');

  const isElectron =
    typeof window !== 'undefined' && 'selfEngineDesktop' in window;

  // Merge any connected remote Hub workers cleanly into the pool
  const allSeats = useMemo<ArmySeat[]>(() => {
    const remoteSeats: ArmySeat[] = workers.map((w) => {
      const provider: SeatProvider = w.provider.toLowerCase().includes('claude')
        ? 'Claude'
        : w.provider.toLowerCase().includes('openai')
          ? 'ChatGPT'
          : 'Gemini';
      return {
        id: `hub-${w.id}`,
        name: w.name,
        provider,
        url: w.deviceId || 'remote-worker',
        capabilities: [w.tier, w.provider],
        source: w.provider === 'web-relay' ? 'web' : 'cli',
        status:
          w.status === 'busy'
            ? 'busy'
            : w.status === 'cooldown'
              ? 'cooldown'
              : w.status === 'quarantined' || w.status === 'offline'
                ? 'needs_login'
                : 'ready',
        assignedRole: w.activeTaskId ? w.roles[0] || 'Worker' : null,
        assignedStepId: w.activeTaskId ?? null,
        stagedOverlay: w.activeTaskId
          ? `Active Hub task: ${w.activeTaskId}`
          : 'In Pool · Connected via Hub',
        livePreview: `Remote ${w.provider} worker (${w.model}) available in pool.`
      };
    });
    return [...seats, ...remoteSeats];
  }, [seats, workers]);

  const assignedSeats = useMemo(
    () => allSeats.filter((s) => s.status === 'busy' && s.assignedStepId),
    [allSeats]
  );

  const poolSeats = useMemo(
    () => allSeats.filter((s) => !(s.status === 'busy' && s.assignedStepId)),
    [allSeats]
  );

  const stageSeats = useMemo(() => seats.slice(0, 4), [seats]);
  const focusedSeat = useMemo(
    () => allSeats.find((s) => s.id === focusedSeatId) ?? seats[0],
    [allSeats, focusedSeatId, seats]
  );

  const missionFinished = mission.steps.every((s) => s.status === 'done');

  const focusContainer = (seatId: string) => {
    setFocusedSeatId(seatId);
    setStageMode('focus');
  };

  const handleReleaseSeat = (seatId: string) => {
    setSeats((prev) =>
      prev.map((s) =>
        s.id === seatId
          ? {
              ...s,
              status: 'ready',
              assignedRole: null,
              assignedStepId: null,
              stagedOverlay: 'In Pool · Waiting for One Mind',
              livePreview: 'Released back to Available Pool and ready for the next task.'
            }
          : s
      )
    );
    onNotify('info', 'Released seat back to Available Pool');
  };

  const handleAdvancePlan = useCallback(() => {
    let releasedSeatId: string | null = null;
    let newlyAssigned: { seatId: string; role: string; stepId: string; label: string } | null = null;
    let shouldOpenDrawer = false;

    setMission((prev) => {
      const nextSteps = prev.steps.map((s) => ({ ...s }));
      const runningIdx = nextSteps.findIndex((s) => s.status === 'running');
      const pendingIdx = nextSteps.findIndex((s) => s.status === 'pending');

      // 1. Complete currently running step and release its seat back to the pool
      if (runningIdx !== -1) {
        const doneStep = nextSteps[runningIdx];
        releasedSeatId = doneStep.seatId;
        nextSteps[runningIdx] = {
          ...doneStep,
          status: 'done',
          progress: 100,
          streamedResult: doneStep.seatName
            ? `Completed ${doneStep.label} via ${doneStep.seatName} (${doneStep.role}). Released back to Available Pool.`
            : `Completed ${doneStep.label}.`
        };
      }

      // 2. Dynamically pick best available seat from pool for the next pending step
      if (pendingIdx !== -1) {
        const nextStep = nextSteps[pendingIdx];
        const candidatePool = seats.map((s) =>
          s.id === releasedSeatId
            ? { ...s, status: 'ready' as const, assignedRole: null, assignedStepId: null }
            : s
        );

        const picked =
          (nextStep.seatId ? candidatePool.find((s) => s.id === nextStep.seatId) : null) ??
          pickBestSeatForStep(candidatePool, nextStep.requiredCapability);

        if (picked) {
          newlyAssigned = {
            seatId: picked.id,
            role: nextStep.role,
            stepId: nextStep.id,
            label: nextStep.label
          };
          nextSteps[pendingIdx] = {
            ...nextStep,
            seatId: picked.id,
            seatName: picked.name,
            status: 'running',
            progress: 62,
            streamedResult: `One Mind picked ${picked.name} from pool and assigned "${nextStep.role}" for ${nextStep.label}…`
          };
        } else {
          nextSteps[pendingIdx] = {
            ...nextStep,
            status: 'running',
            progress: 35,
            streamedResult: `Waiting for a ready seat in Available Pool (${nextStep.requiredCapability})…`
          };
        }
      } else {
        shouldOpenDrawer = nextSteps.every((s) => s.status === 'done');
      }

      return { ...prev, steps: nextSteps };
    });

    if (releasedSeatId || newlyAssigned) {
      setSeats((prev) =>
        prev.map((s) => {
          if (newlyAssigned && s.id === newlyAssigned.seatId) {
            return {
              ...s,
              status: 'busy',
              assignedRole: newlyAssigned.role,
              assignedStepId: newlyAssigned.stepId,
              stagedOverlay: `Staged as ${newlyAssigned.role}: ${newlyAssigned.label}`,
              livePreview: `One Mind dynamically assigned this seat as ${newlyAssigned.role} for "${newlyAssigned.label}". Streaming live response…`
            };
          }
          if (releasedSeatId && s.id === releasedSeatId) {
            return {
              ...s,
              status: 'ready',
              assignedRole: null,
              assignedStepId: null,
              stagedOverlay: 'In Pool · Waiting for One Mind',
              livePreview: 'Finished step and returned to Available Pool automatically.'
            };
          }
          return s;
        })
      );
    }

    if (shouldOpenDrawer) {
      setAutoRun(false);
      window.setTimeout(() => setDrawerOpen(true), 160);
    }
  }, [seats]);

  // Hands-free Auto-Run loop
  useEffect(() => {
    if (!autoRun || missionFinished) return;
    const timer = window.setTimeout(() => {
      handleAdvancePlan();
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [autoRun, missionFinished, mission.steps, handleAdvancePlan]);

  const handleRunGoal = (
    e: React.FormEvent,
    overrideGoal?: string,
    kind: 'discovery' | 'build' = 'discovery'
  ) => {
    e.preventDefault();
    const text = (overrideGoal ?? goalInput).trim();
    if (!text) return;

    const stepDefs =
      kind === 'build'
        ? [
            { label: 'Architecture', requiredCapability: 'Specs', role: 'Architect' },
            { label: 'Implement UI', requiredCapability: 'Best for Code', role: 'Builder' },
            { label: 'Wire Bridge', requiredCapability: 'Best for Code', role: 'Engineer' },
            { label: 'Verify & Test', requiredCapability: 'Reasoning', role: 'QA Skeptic' }
          ]
        : [
            { label: 'Explore', requiredCapability: 'Deep Research', role: 'Researcher' },
            { label: 'Cross-check', requiredCapability: 'Live Citations', role: 'Fact-Checker' },
            { label: 'Build spec', requiredCapability: 'Best for Code', role: 'Architect' },
            { label: 'Critique', requiredCapability: 'Reasoning', role: 'Skeptic' }
          ];

    // Release all seats first, then assign ONLY Step 1 just-in-time
    const resetPool: ArmySeat[] = seats.map((s) =>
      s.status === 'busy'
        ? {
            ...s,
            status: 'ready',
            assignedRole: null,
            assignedStepId: null,
            stagedOverlay: 'In Pool · Waiting for One Mind'
          }
        : s
    );
    const firstPick = pickBestSeatForStep(resetPool, stepDefs[0].requiredCapability);

    const nextSteps: PlanStep[] = stepDefs.map((def, idx) => {
      const isFirst = idx === 0 && firstPick;
      return {
        id: `step-${Date.now()}-${idx}`,
        label: def.label,
        requiredCapability: def.requiredCapability,
        role: def.role,
        seatId: isFirst ? firstPick.id : null,
        seatName: isFirst ? firstPick.name : null,
        status: idx === 0 ? 'running' : 'pending',
        progress: idx === 0 ? 48 : 0,
        streamedResult: isFirst
          ? `One Mind picked ${firstPick.name} from Available Pool as "${def.role}" for "${text}"…`
          : ''
      };
    });

    setSeats(
      resetPool.map((s) =>
        firstPick && s.id === firstPick.id
          ? {
              ...s,
              status: 'busy',
              assignedRole: nextSteps[0].role,
              assignedStepId: nextSteps[0].id,
              stagedOverlay: `Staged as ${nextSteps[0].role}: ${nextSteps[0].label} — ${text.slice(0, 38)}`,
              livePreview: `One Mind picked this seat from the pool for "${text}".`
            }
          : s
      )
    );

    setMission({
      id: `run-${Date.now()}`,
      goal: text,
      kind,
      steps: nextSteps,
      summary: `One Mind planned ${stepDefs.length} dynamic steps for "${text}", assigning the best available pool seat just-in-time for each step and releasing it immediately upon completion.`,
      evidence: [
        {
          id: `ev-${Date.now()}-1`,
          claim: `Initial synthesis dispatched to ${firstPick?.name ?? 'pending pool seat'} based on "${stepDefs[0].requiredCapability}" capability match.`,
          source: 'One Mind Router',
          confidence: 0.94
        }
      ],
      contradictions: [
        'Remaining steps stay unassigned until execution so faster or freshly cooled-down seats can be chosen dynamically.'
      ]
    });

    if (!overrideGoal) setGoalInput('');
    onNotify('info', `Mission started — Step 1 assigned to ${firstPick?.name ?? 'pool queue'}`);
  };

  const handleOverrideStepSeat = (stepId: string, nextSeatId: string) => {
    setEditingStepId(null);
    if (!nextSeatId) {
      // Return to Auto (One Mind decides)
      setMission((prev) => ({
        ...prev,
        steps: prev.steps.map((s) =>
          s.id === stepId ? { ...s, seatId: null, seatName: null } : s
        )
      }));
      return;
    }
    const chosen = allSeats.find((s) => s.id === nextSeatId);
    if (!chosen) return;
    setMission((prev) => ({
      ...prev,
      steps: prev.steps.map((s) =>
        s.id === stepId ? { ...s, seatId: chosen.id, seatName: chosen.name } : s
      )
    }));
    onNotify('info', `Manually pinned step to ${chosen.name}`);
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
                stagedOverlay: 'In Pool · Waiting for One Mind',
                livePreview: 'Authenticated and added to Available Pool — ready for dynamic routing.'
              }
            : s
        )
      );
      setFocusedSeatId(item.seatId);
      onNotify('info', `${item.label.replace(' needs login', '')} joined the Available Pool`);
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
      capabilities: PROVIDER_CAPABILITIES[newSeatProvider],
      source: 'web',
      status: 'ready',
      assignedRole: null,
      assignedStepId: null,
      stagedOverlay: 'In Pool · Waiting for One Mind',
      livePreview: `Added to Available Pool (${PROVIDER_URLS[newSeatProvider]}). One Mind will assign a role automatically when a matching step runs.`
    };
    setSeats((prev) => [...prev, created]);
    setFocusedSeatId(created.id);
    setNewSeatName('');
    setShowAddSeat(false);
    onNotify('info', `Added "${name}" to Available Pool`);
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

  const renderSeatCard = (seat: ArmySeat) => (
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
        {seat.assignedRole ? (
          <span style={{ color: 'var(--clay-sky)', fontWeight: 700 }}>
            → {seat.assignedRole}
          </span>
        ) : seat.status === 'needs_login' ? (
          <span style={{ color: 'var(--clay-rose)', fontWeight: 700 }}>login required</span>
        ) : seat.status === 'cooldown' ? (
          <span style={{ color: 'var(--clay-amber)', fontWeight: 700 }}>cooldown</span>
        ) : (
          <span>free · ready for auto-assign</span>
        )}

        {seat.assignedRole && seat.source === 'web' && (
          <span
            className="mc-release-btn"
            role="button"
            tabIndex={0}
            onClick={(ev) => {
              ev.stopPropagation();
              handleReleaseSeat(seat.id);
            }}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter' || ev.key === ' ') {
                ev.stopPropagation();
                handleReleaseSeat(seat.id);
              }
            }}
          >
            Release
          </span>
        )}
      </div>

      <div className="mc-seat-tags">
        {seat.capabilities.map((cap) => (
          <span key={cap} className="mc-mini-tag">
            {cap}
          </span>
        ))}
      </div>
    </button>
  );

  return (
    <div className="mc-deck-shell" aria-label="Mission Control">
      {/* Main 3-Column Flight Deck */}
      <div className="mc-flight-grid">
        {/* 1. ARMY (Left Rail — Dynamic Pool) */}
        <aside className="mc-clay-pane" aria-label="Army pool">
          <div className="mc-pane-head">
            <span className="mc-pane-kicker">Army Pool</span>
            <span className="mc-pill mc-pill-sage">
              {allSeats.filter((s) => s.status === 'ready').length} free · {allSeats.length} total
            </span>
          </div>

          <div className="mc-pane-body">
            {/* Dynamically assigned seats */}
            <div className="mc-dept-group">
              <div className="mc-dept-label">
                <span>Assigned to Mission</span>
                <span>{assignedSeats.length}</span>
              </div>
              {assignedSeats.length === 0 ? (
                <div className="mc-pool-empty">
                  All seats are free — One Mind will pull from the pool as steps run.
                </div>
              ) : (
                assignedSeats.map(renderSeatCard)
              )}
            </div>

            {/* Available unassigned pool */}
            <div className="mc-dept-group">
              <div className="mc-dept-label">
                <span>Available Pool</span>
                <span>{poolSeats.length}</span>
              </div>
              {poolSeats.map(renderSeatCard)}
            </div>

            {showAddSeat && (
              <form className="mc-add-seat-box" onSubmit={handleAddSeat}>
                <select
                  className="mc-clay-input"
                  value={newSeatProvider}
                  onChange={(e) => setNewSeatProvider(e.target.value as SeatProvider)}
                >
                  <option value="Gemini">Google Gemini</option>
                  <option value="Claude">Claude</option>
                  <option value="ChatGPT">ChatGPT</option>
                  <option value="Perplexity">Perplexity</option>
                  <option value="NotebookLM">NotebookLM</option>
                  <option value="Grok">Grok</option>
                </select>
                <input
                  type="text"
                  className="mc-clay-input"
                  placeholder="Optional label (e.g. Personal Gmail)"
                  value={newSeatName}
                  onChange={(e) => setNewSeatName(e.target.value)}
                />
                <div style={{ fontSize: 10.5, color: 'var(--clay-text-muted)' }}>
                  No role needed — One Mind assigns it dynamically.
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="submit"
                    className="mc-clay-btn mc-clay-btn-accent mc-clay-btn-sm"
                    style={{ flex: 1 }}
                  >
                    Add to Pool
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
              + Add seat to pool
            </button>
          </div>
        </aside>

        {/* 2. ONE MIND (Center — Just-in-Time Router) */}
        <section className="mc-clay-pane" aria-label="One Mind">
          <div className="mc-pane-head">
            <span className="mc-pane-kicker">One Mind</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {tasks.length > 0 && (
                <span className="mc-pill mc-pill-lavender">{tasks.length} hub tasks</span>
              )}
              <span className="mc-pill mc-pill-sky">JIT Auto-Assign</span>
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
                  Decides seat later · returns to pool when done
                </span>
              </div>
            </form>

            {/* Live Plan & Just-in-Time Seat Assignments */}
            <div className="mc-goal-card">
              <div className="mc-goal-header">
                <div>
                  <div className="mc-goal-quote">“{mission.goal}”</div>
                  <div className="mc-goal-sub">
                    Plan · {mission.steps.filter((s) => s.status === 'done').length}/{mission.steps.length} complete · future steps stay Auto until started
                  </div>
                </div>
                <span className={`mc-pill ${missionFinished ? 'mc-pill-sage' : 'mc-pill-sky'}`}>
                  {missionFinished ? 'Complete' : autoRun ? 'Auto-Running' : 'Running'}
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

                          {editingStepId === step.id ? (
                            <select
                              className="mc-seat-override-select"
                              autoFocus
                              value={step.seatId ?? ''}
                              onBlur={() => setEditingStepId(null)}
                              onChange={(ev) => handleOverrideStepSeat(step.id, ev.target.value)}
                            >
                              <option value="">Auto (One Mind decides)</option>
                              {allSeats
                                .filter((s) => s.status !== 'needs_login')
                                .map((s) => (
                                  <option key={s.id} value={s.id}>
                                    {s.name} ({s.status})
                                  </option>
                                ))}
                            </select>
                          ) : step.seatName ? (
                            <button
                              type="button"
                              className="mc-step-seat"
                              onClick={() =>
                                step.status === 'pending'
                                  ? setEditingStepId(step.id)
                                  : step.seatId && focusContainer(step.seatId)
                              }
                              title={
                                step.status === 'pending'
                                  ? 'Click to change seat or return to Auto'
                                  : 'Focus this container on Live Stage'
                              }
                            >
                              {step.seatName}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="mc-auto-pill"
                              onClick={() => setEditingStepId(step.id)}
                              title="Click to pin a specific seat, or leave on Auto"
                            >
                              Auto · One Mind decides
                            </button>
                          )}

                          <span className="mc-mini-tag">{step.role}</span>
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
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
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
                    className={`mc-clay-btn mc-clay-btn-sm ${autoRun ? 'mc-clay-btn-sage' : ''}`}
                    disabled={missionFinished}
                    onClick={() => setAutoRun((v) => !v)}
                  >
                    {autoRun ? '■ Stop Auto-Run' : '▶ Auto-Run'}
                  </button>
                </div>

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
                        <strong>{seat.assignedRole ? 'One Mind:' : 'Pool:'}</strong>{' '}
                        {seat.stagedOverlay}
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
                            {focusedSeat.name}
                            {focusedSeat.assignedRole ? ` · ${focusedSeat.assignedRole}` : ' · In Pool'}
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
                        <strong>{focusedSeat.assignedRole ? 'One Mind Overlay:' : 'Pool Status:'}</strong>{' '}
                        {focusedSeat.stagedOverlay}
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
                        <span className="mc-pill">
                          {focusedSeat.assignedRole ? `Assigned: ${focusedSeat.assignedRole}` : 'Available Pool'}
                        </span>
                        <div style={{ display: 'flex', gap: 6 }}>
                          {focusedSeat.capabilities.map((c) => (
                            <span key={c} className="mc-mini-tag">
                              {c}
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
