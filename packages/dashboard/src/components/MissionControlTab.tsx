import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BoardMessage, TaskRecord, WorkerProfile } from '@self-engine/protocol';
import '../styles/mission-control.css';
import { CommandPalette } from './CommandPalette';
import { FloatingActionPill, type NeedsYouItem } from './FloatingActionPill';
import { ResultsDrawer } from './ResultsDrawer';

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
  autoRouted: boolean;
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

export interface MissionControlTabProps {
  workers: WorkerProfile[];
  tasks: TaskRecord[];
  messages: BoardMessage[];
  onNotify: (kind: 'info' | 'error', text: string) => void;
  leftSidebarOpen?: boolean;
  rightStageOpen?: boolean;
  commandPaletteOpen?: boolean;
  onToggleLeftSidebar?: () => void;
  onToggleRightStage?: () => void;
  onOpenRightStage?: () => void;
  onSetCommandPaletteOpen?: (open: boolean) => void;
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
      'Cross-checking Electron persist:container-<id> isolation specs and token limits against release notes… 3/4 citations verified.'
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
      autoRouted: true,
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
      autoRouted: true,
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
      autoRouted: true,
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
      autoRouted: true,
      status: 'pending',
      progress: 0,
      streamedResult: ''
    }
  ],
  summary:
    'A pool-first Mission Control backed by isolated Electron session partitions lets you add any number of AI accounts with zero upfront role assignment. One Mind picks the highest-capability available seat right as each step starts, injects its temporary persona, and returns it to the pool once finished.',
  evidence: [
    {
      id: 'ev-1',
      claim:
        'Electron persist:container-<id> partitions isolate Google/AI cookies per seat at ~1/4 the RAM of browser containers.',
      source: 'Gemini #1 · Released to Pool',
      confidence: 0.94
    },
    {
      id: 'ev-2',
      claim:
        'Dynamic just-in-time seat assignment maximizes utilization and prevents idle locked accounts during multi-step runs.',
      source: 'One Mind Telemetry',
      confidence: 0.96
    },
    {
      id: 'ev-3',
      claim:
        'Automatic cooldown failover prevents burst rate limits from stalling multi-step discovery pipelines.',
      source: 'Perplexity #1 · Live Check',
      confidence: 0.91
    }
  ],
  contradictions: [
    'Perplexity free tier rate-limits burst parallel queries after ~12 req/min — One Mind automatically falls back to Gemini or NotebookLM when Perplexity enters cooldown.'
  ]
};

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

function getDesktopBridge(): Record<string, unknown> | null {
  if (typeof window === 'undefined' || !('selfEngineDesktop' in window)) {
    return null;
  }
  const bridge = (window as unknown as { selfEngineDesktop?: unknown }).selfEngineDesktop;
  return bridge && typeof bridge === 'object' ? (bridge as Record<string, unknown>) : {};
}

export function MissionControlTab({
  workers,
  tasks,
  onNotify,
  leftSidebarOpen,
  rightStageOpen,
  commandPaletteOpen,
  onToggleLeftSidebar,
  onToggleRightStage,
  onOpenRightStage,
  onSetCommandPaletteOpen
}: MissionControlTabProps) {
  // Optional controlled pane state with standalone fallback
  const [internalLeftOpen, setInternalLeftOpen] = useState(false);
  const [internalRightOpen, setInternalRightOpen] = useState(false);
  const [internalCmdkOpen, setInternalCmdkOpen] = useState(false);

  const isLeftOpen = leftSidebarOpen ?? internalLeftOpen;
  const isRightOpen = rightStageOpen ?? internalRightOpen;
  const isCmdkOpen = commandPaletteOpen ?? internalCmdkOpen;

  const toggleLeftSidebar = useCallback(() => {
    if (onToggleLeftSidebar) {
      onToggleLeftSidebar();
    } else {
      setInternalLeftOpen((v) => !v);
    }
  }, [onToggleLeftSidebar]);

  const ensureLeftSidebarOpen = useCallback(() => {
    if (!isLeftOpen) {
      if (onToggleLeftSidebar) {
        onToggleLeftSidebar();
      } else {
        setInternalLeftOpen(true);
      }
    }
  }, [isLeftOpen, onToggleLeftSidebar]);

  const toggleRightStage = useCallback(() => {
    if (onToggleRightStage) {
      onToggleRightStage();
    } else {
      setInternalRightOpen((v) => !v);
    }
  }, [onToggleRightStage]);

  const openRightStage = useCallback(() => {
    if (onOpenRightStage) {
      onOpenRightStage();
    } else if (!isRightOpen) {
      if (onToggleRightStage) {
        onToggleRightStage();
      } else {
        setInternalRightOpen(true);
      }
    }
  }, [isRightOpen, onOpenRightStage, onToggleRightStage]);

  const setCmdkOpen = useCallback(
    (next: boolean) => {
      if (onSetCommandPaletteOpen) {
        onSetCommandPaletteOpen(next);
      } else {
        setInternalCmdkOpen(next);
      }
    },
    [onSetCommandPaletteOpen]
  );

  // Calm first-try initial state: plan collapsed, needsYou empty, drawer closed
  const [seats, setSeats] = useState<ArmySeat[]>(INITIAL_SEATS);
  const [missionHistory, setMissionHistory] = useState<MissionRun[]>([INITIAL_MISSION]);
  const [activeMissionId, setActiveMissionId] = useState<string>(INITIAL_MISSION.id);
  const [needsYou, setNeedsYou] = useState<NeedsYouItem[]>([]);

  const [planExpanded, setPlanExpanded] = useState(false);
  const [goalInput, setGoalInput] = useState('');
  const [stageMode, setStageMode] = useState<'grid' | 'focus'>('grid');
  const [focusedSeatId, setFocusedSeatId] = useState<string>(INITIAL_SEATS[1].id);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [showAddSeat, setShowAddSeat] = useState(false);
  const [autoRun, setAutoRun] = useState(false);
  const [editingStepId, setEditingStepId] = useState<string | null>(null);

  // Minimal Add Seat state (Provider + optional label only)
  const [newSeatName, setNewSeatName] = useState('');
  const [newSeatProvider, setNewSeatProvider] = useState<SeatProvider>('Gemini');
  const addSeatInputRef = useRef<HTMLInputElement | null>(null);
  const seenHubNeedsRef = useRef<Set<string>>(new Set());

  const desktopBridge = getDesktopBridge();
  const isElectron = desktopBridge !== null;

  const activeMission = useMemo(
    () => missionHistory.find((m) => m.id === activeMissionId) ?? missionHistory[0],
    [missionHistory, activeMissionId]
  );

  const updateActiveMission = useCallback(
    (updater: (prev: MissionRun) => MissionRun) => {
      setMissionHistory((prevList) =>
        prevList.map((m) => (m.id === activeMission.id ? updater(m) : m))
      );
    },
    [activeMission.id]
  );

  const enqueueNeed = useCallback((item: NeedsYouItem) => {
    setNeedsYou((prev) => (prev.some((n) => n.id === item.id) ? prev : [...prev, item]));
  }, []);

  // Sync any pending Hub approvals/escalations into the Floating Glass Action Pill
  useEffect(() => {
    for (const task of tasks) {
      if (task.status === 'pending_approval' || task.status === 'escalated') {
        const needId = `hub-task-${task.id}`;
        if (!seenHubNeedsRef.current.has(needId)) {
          seenHubNeedsRef.current.add(needId);
          enqueueNeed({
            id: needId,
            kind: task.status === 'escalated' ? 'escalation' : 'tool',
            label: task.title || `Approve Hub task ${task.id}`,
            code: task.target || undefined
          });
        }
      }
    }
  }, [tasks, enqueueNeed]);

  // Merge any connected Hub workers cleanly into the pool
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

  const focusedSeat = useMemo(
    () => allSeats.find((s) => s.id === focusedSeatId) ?? allSeats[0],
    [allSeats, focusedSeatId]
  );

  const missionFinished = activeMission.steps.every((s) => s.status === 'done');

  const focusContainer = useCallback(
    (seatId: string) => {
      setFocusedSeatId(seatId);
      setStageMode('focus');
      openRightStage();
    },
    [openRightStage]
  );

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
    let queuedNeed: NeedsYouItem | null = null;

    const targetMissionId = activeMission.id;
    const nextSteps = activeMission.steps.map((s) => ({ ...s }));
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

    // 2. Just-in-time seat assignment for the next pending step
    if (pendingIdx !== -1) {
      const nextStep = nextSteps[pendingIdx];
      const candidatePool = seats.map((s) =>
        s.id === releasedSeatId
          ? { ...s, status: 'ready' as const, assignedRole: null, assignedStepId: null }
          : s
      );

      const pinnedSeat = nextStep.seatId
        ? candidatePool.find((s) => s.id === nextStep.seatId)
        : null;

      // Check if step hits a login-gated seat or verification tool approval
      const loginCapabilityMatch = candidatePool.find(
        (s) =>
          s.status === 'needs_login' &&
          s.capabilities.some(
            (cap) => cap.toLowerCase() === nextStep.requiredCapability.toLowerCase()
          )
      );

      if (pinnedSeat && pinnedSeat.status === 'needs_login') {
        queuedNeed = {
          id: `need-login-${pinnedSeat.id}`,
          kind: 'login',
          label: `${pinnedSeat.name} needs login`,
          seatId: pinnedSeat.id
        };
        nextSteps[pendingIdx] = {
          ...nextStep,
          status: 'running',
          progress: 25,
          streamedResult: `Paused on ${pinnedSeat.name} — awaiting 1-click sign-in in Floating Action Pill.`
        };
      } else {
        if (loginCapabilityMatch) {
          queuedNeed = {
            id: `need-login-${loginCapabilityMatch.id}`,
            kind: 'login',
            label: `${loginCapabilityMatch.name} needs login`,
            seatId: loginCapabilityMatch.id
          };
        } else if (activeMission.kind === 'build' && nextStep.label === 'Verify & Test') {
          queuedNeed = {
            id: 'need-tool-test',
            kind: 'tool',
            label: 'Run in ~/Documents/Self Engine?',
            code: 'npm test'
          };
        }

        const picked =
          (pinnedSeat && pinnedSeat.status === 'ready' ? pinnedSeat : null) ??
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
      }
    } else {
      shouldOpenDrawer = nextSteps.every((s) => s.status === 'done');
    }

    setMissionHistory((prevList) =>
      prevList.map((m) => (m.id === targetMissionId ? { ...m, steps: nextSteps } : m))
    );

    if (queuedNeed) {
      enqueueNeed(queuedNeed);
    }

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
  }, [activeMission, seats, enqueueNeed]);

  const handleAdvancePlanRef = useRef(handleAdvancePlan);
  handleAdvancePlanRef.current = handleAdvancePlan;

  // Hands-free Auto-Run loop
  useEffect(() => {
    if (!autoRun || missionFinished) return;
    const timer = window.setTimeout(() => {
      handleAdvancePlanRef.current();
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [autoRun, missionFinished, activeMission.steps]);

  const dispatchGoal = useCallback(
    (rawGoal: string, kindOverride?: 'discovery' | 'build') => {
      const text = rawGoal.trim();
      if (!text) return;

      const effectiveKind: 'discovery' | 'build' =
        kindOverride ?? (/\b(build|prototype|test)\b/i.test(text) ? 'build' : 'discovery');

      const stepDefs =
        effectiveKind === 'build'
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

      // Release currently busy seats first, then assign ONLY Step 1 just-in-time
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
      const runId = `run-${Date.now()}`;

      const nextSteps: PlanStep[] = stepDefs.map((def, idx) => {
        const isFirst = idx === 0 && firstPick;
        return {
          id: `step-${runId}-${idx}`,
          label: def.label,
          requiredCapability: def.requiredCapability,
          role: def.role,
          seatId: isFirst ? firstPick.id : null,
          seatName: isFirst ? firstPick.name : null,
          autoRouted: true,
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

      const newRun: MissionRun = {
        id: runId,
        goal: text,
        kind: effectiveKind,
        steps: nextSteps,
        summary: `One Mind planned ${stepDefs.length} dynamic steps for "${text}", assigning the best available pool seat just-in-time for each step and releasing it immediately upon completion.`,
        evidence: [
          {
            id: `ev-${runId}-1`,
            claim: `Initial synthesis dispatched to ${firstPick?.name ?? 'pending pool seat'} based on "${stepDefs[0].requiredCapability}" capability match.`,
            source: 'One Mind Router',
            confidence: 0.94
          }
        ],
        contradictions: [
          'Remaining steps stay unassigned until execution so faster or freshly cooled-down seats can be chosen dynamically.'
        ]
      };

      setMissionHistory((prev) => [newRun, ...prev]);
      setActiveMissionId(runId);
      setPlanExpanded(true);
      setAutoRun(false);

      // Staging a build goal deterministically queues laptop tool verification
      if (effectiveKind === 'build') {
        enqueueNeed({
          id: 'need-tool-test',
          kind: 'tool',
          label: 'Run in ~/Documents/Self Engine?',
          code: 'npm test'
        });
      }

      onNotify('info', `Mission started — Step 1 assigned to ${firstPick?.name ?? 'pool queue'}`);
    },
    [seats, enqueueNeed, onNotify]
  );

  const handleRunGoal = (
    e: React.FormEvent,
    overrideGoal?: string,
    kind?: 'discovery' | 'build'
  ) => {
    e.preventDefault();
    const text = (overrideGoal ?? goalInput).trim();
    if (!text) return;
    dispatchGoal(text, kind);
    if (!overrideGoal) setGoalInput('');
  };

  const handleOverrideStepSeat = (stepId: string, nextSeatId: string) => {
    setEditingStepId(null);
    if (!nextSeatId) {
      // Return to Auto (One Mind decides) — restore autoRouted: true
      updateActiveMission((prev) => ({
        ...prev,
        steps: prev.steps.map((s) =>
          s.id === stepId ? { ...s, seatId: null, seatName: null, autoRouted: true } : s
        )
      }));
      return;
    }
    const chosen = allSeats.find((s) => s.id === nextSeatId);
    if (!chosen) return;
    updateActiveMission((prev) => ({
      ...prev,
      steps: prev.steps.map((s) =>
        s.id === stepId
          ? { ...s, seatId: chosen.id, seatName: chosen.name, autoRouted: false }
          : s
      )
    }));
    onNotify('info', `Manually pinned step to ${chosen.name}`);
  };

  const handleResolveNeed = (item: NeedsYouItem, approved: boolean) => {
    setNeedsYou((prev) => prev.filter((n) => n.id !== item.id));
    if (item.kind === 'login' && item.seatId && approved) {
      const seatId = item.seatId;
      setSeats((prev) =>
        prev.map((s) =>
          s.id === seatId
            ? {
                ...s,
                status: 'ready',
                stagedOverlay: 'In Pool · Waiting for One Mind',
                livePreview: 'Authenticated and added to Available Pool — ready for dynamic routing.'
              }
            : s
        )
      );
      // Optionally notify desktop bridge safely if present
      if (desktopBridge && typeof desktopBridge.openSeatLogin === 'function') {
        try {
          (desktopBridge.openSeatLogin as (id: string) => void)(seatId);
        } catch {
          // ignore stub error
        }
      }
      setFocusedSeatId(seatId);
      onNotify('info', `${item.label.replace(' needs login', '')} joined the Available Pool`);
      return;
    }

    onNotify(
      approved ? 'info' : 'error',
      `${approved ? 'Approved' : 'Dismissed'}: ${item.code ? `${item.code} ` : ''}${item.label}`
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

  const handleAddSeatFromPalette = useCallback(() => {
    ensureLeftSidebarOpen();
    setShowAddSeat(true);
    window.setTimeout(() => {
      addSeatInputRef.current?.focus();
    }, 20);
  }, [ensureLeftSidebarOpen]);

  const handleHandoffToBuild = () => {
    setDrawerOpen(false);
    dispatchGoal(`Build working prototype from: ${activeMission.goal}`, 'build');
  };

  const handleSaveToKb = () => {
    updateActiveMission((prev) => ({ ...prev, savedToKb: true }));
    onNotify('info', 'Saved Discovery Report & Evidence to local knowledge base');
  };

  const handleRequestApprovalCheck = useCallback(() => {
    const loginSeat = seats.find((s) => s.status === 'needs_login');
    if (loginSeat) {
      enqueueNeed({
        id: `need-login-${loginSeat.id}`,
        kind: 'login',
        label: `${loginSeat.name} needs login`,
        seatId: loginSeat.id
      });
    } else {
      enqueueNeed({
        id: 'need-tool-test',
        kind: 'tool',
        label: 'Run in ~/Documents/Self Engine?',
        code: 'npm test'
      });
    }
  }, [seats, enqueueNeed]);

  const workspaceClass = [
    'mc-workspace',
    isLeftOpen && isRightOpen
      ? 'mc-workspace--both-open'
      : isLeftOpen
        ? 'mc-workspace--left-open'
        : isRightOpen
          ? 'mc-workspace--right-open'
          : ''
  ]
    .filter(Boolean)
    .join(' ');

  const doneCount = activeMission.steps.filter((s) => s.status === 'done').length;

  const renderSeatCard = (seat: ArmySeat) => (
    <button
      key={seat.id}
      type="button"
      className={`mc-seat-row ${isRightOpen && focusedSeat?.id === seat.id ? 'active' : ''}`}
      onClick={() => focusContainer(seat.id)}
    >
      <div className="mc-seat-top">
        <div className="mc-seat-ident">
          <span className={`mc-dot mc-dot-${seat.status}`} title={seat.status} />
          <span className="mc-seat-name">{seat.name}</span>
        </div>
        <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>{seat.source}</span>
      </div>

      <div className="mc-seat-meta">
        {seat.assignedRole ? (
          <span style={{ color: 'var(--accent-hover)', fontWeight: 500 }}>
            → {seat.assignedRole}
          </span>
        ) : seat.status === 'needs_login' ? (
          <span style={{ color: '#fca5a5' }}>login required</span>
        ) : seat.status === 'cooldown' ? (
          <span style={{ color: '#fcd34d' }}>cooldown</span>
        ) : (
          <span>free · ready</span>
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
    </button>
  );

  return (
    <div className="mc-shell" aria-label="Mission Control">
      <div className={workspaceClass}>
        {/* 1. COLLAPSIBLE LEFT SIDEBAR (Dynamic Pool & Compact Mission History) */}
        {isLeftOpen && (
          <aside className="mc-sidebar-left" aria-label="Pool sidebar">
            <div className="mc-pane-head">
              <span className="mc-pane-kicker">Pool</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span className="mc-pill">
                  {allSeats.filter((s) => s.status === 'ready').length}/{allSeats.length} free
                </span>
                <button
                  type="button"
                  className="mc-btn mc-btn-ghost mc-btn-sm"
                  onClick={toggleLeftSidebar}
                  aria-label="Close Pool sidebar"
                >
                  ✕
                </button>
              </div>
            </div>

            <div className="mc-pane-body">
              <div className="mc-pool-group">
                <div className="mc-pool-label">
                  <span>Assigned</span>
                  <span>{assignedSeats.length}</span>
                </div>
                {assignedSeats.length === 0 ? (
                  <div className="mc-pool-empty">
                    All seats free — One Mind assigns just-in-time.
                  </div>
                ) : (
                  assignedSeats.map(renderSeatCard)
                )}
              </div>

              <div className="mc-pool-group">
                <div className="mc-pool-label">
                  <span>Available Pool</span>
                  <span>{poolSeats.length}</span>
                </div>
                {poolSeats.map(renderSeatCard)}
              </div>

              {showAddSeat && (
                <form className="mc-add-seat-box" onSubmit={handleAddSeat}>
                  <select
                    className="mc-input"
                    aria-label="Seat provider"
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
                  <input
                    ref={addSeatInputRef}
                    type="text"
                    className="mc-input"
                    placeholder="Optional label (e.g. Work Account)"
                    aria-label="Optional seat label"
                    value={newSeatName}
                    onChange={(e) => setNewSeatName(e.target.value)}
                  />
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="submit"
                      className="mc-btn mc-btn-primary mc-btn-sm"
                      style={{ flex: 1 }}
                    >
                      Add seat
                    </button>
                    <button
                      type="button"
                      className="mc-btn mc-btn-sm"
                      onClick={() => setShowAddSeat(false)}
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              )}

              <div className="mc-pool-group">
                <div className="mc-pool-label">
                  <span>Mission History</span>
                  <span>{missionHistory.length}</span>
                </div>
                <div className="mc-history-list">
                  {missionHistory.map((run) => {
                    const runDone = run.steps.filter((s) => s.status === 'done').length;
                    const isComplete = runDone === run.steps.length;
                    return (
                      <button
                        key={run.id}
                        type="button"
                        className={`mc-history-item ${run.id === activeMission.id ? 'active' : ''}`}
                        onClick={() => {
                          setActiveMissionId(run.id);
                          setPlanExpanded(true);
                        }}
                      >
                        <div className="mc-history-goal">{run.goal}</div>
                        <div className="mc-history-meta">
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                            <span
                              className={`mc-dot ${isComplete ? 'mc-dot-ready' : 'mc-dot-busy'}`}
                            />
                            {isComplete ? 'done' : 'active'}
                          </span>
                          <span>
                            {runDone}/{run.steps.length} steps
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="mc-pane-foot">
              <button
                type="button"
                className="mc-btn"
                style={{ width: '100%' }}
                onClick={() => setShowAddSeat((v) => !v)}
              >
                + Add seat
              </button>
            </div>
          </aside>
        )}

        {/* 2. CENTER CANVAS (Calm One Mind Prompt + Progressive-Disclosure Plan) */}
        <section className="mc-center-canvas" aria-label="One Mind">
          <div className="mc-center-inner">
            <form className="mc-prompt-shell" onSubmit={(e) => handleRunGoal(e)}>
              <div className="mc-prompt-line">
                <span className="mc-prompt-chevron">&gt;</span>
                <input
                  type="text"
                  className="mc-prompt-input"
                  placeholder="Give One Mind a goal…"
                  aria-label="Give One Mind a goal"
                  value={goalInput}
                  onChange={(e) => setGoalInput(e.target.value)}
                />
                <button type="submit" className="mc-btn mc-btn-primary mc-btn-sm">
                  Dispatch
                </button>
              </div>

              <div className="mc-prompt-bar">
                <div className="mc-prompt-hints">
                  <button
                    type="button"
                    className="mc-hint-chip"
                    onClick={() =>
                      setGoalInput('Compare local AI agent runtimes and build a benchmark')
                    }
                  >
                    Research + Benchmark
                  </button>
                  <button
                    type="button"
                    className="mc-hint-chip"
                    onClick={() =>
                      setGoalInput('Build a working prototype and run verification tests')
                    }
                  >
                    Build Prototype
                  </button>
                  <button
                    type="button"
                    className="mc-hint-chip"
                    onClick={() => setGoalInput('Digest project notes and draft a concise brief')}
                  >
                    Study Notes
                  </button>
                </div>

                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  Press ⌘K for actions
                </span>
              </div>
            </form>

            {!planExpanded ? (
              <div className="mc-plan-toggle-strip">
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  Recent run · {doneCount}/{activeMission.steps.length} steps ·{' '}
                  <span style={{ color: 'var(--text-primary)' }}>{activeMission.goal}</span>
                </span>
                <button
                  type="button"
                  className="mc-btn mc-btn-ghost mc-btn-sm"
                  onClick={() => setPlanExpanded(true)}
                >
                  Show plan
                </button>
              </div>
            ) : (
              <div className="mc-plan-card" aria-label="Mission Plan">
                <div className="mc-goal-header">
                  <div>
                    <div className="mc-goal-quote">{activeMission.goal}</div>
                    <div className="mc-goal-sub">
                      Plan · {doneCount}/{activeMission.steps.length} complete
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span className={`mc-pill ${missionFinished ? 'mc-pill-ready' : 'mc-pill-busy'}`}>
                      {missionFinished ? 'Complete' : autoRun ? 'Auto-Running' : 'Running'}
                    </span>
                    <button
                      type="button"
                      className="mc-btn mc-btn-ghost mc-btn-sm"
                      onClick={() => setPlanExpanded(false)}
                    >
                      Hide
                    </button>
                  </div>
                </div>

                <div className="mc-plan-tree">
                  {activeMission.steps.map((step, idx) => {
                    const isLast = idx === activeMission.steps.length - 1;
                    const icon =
                      step.status === 'done' ? '✓' : step.status === 'running' ? '⟳' : '…';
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
                                aria-label={`Override seat for ${step.label}`}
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

                            <span className="mc-pill">{step.role}</span>

                            {step.autoRouted && (
                              <span className="mc-telemetry-badge">94% · 180ms</span>
                            )}
                          </div>
                          <span className={`mc-step-status-icon ${step.status}`}>{icon}</span>
                        </div>

                        <div className="mc-step-progress">
                          <div
                            className={`mc-step-progress-fill ${step.status === 'done' ? 'done' : ''}`}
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
                      className="mc-btn mc-btn-sm"
                      disabled={missionFinished}
                      onClick={handleAdvancePlan}
                    >
                      {missionFinished ? 'All steps finished ✓' : 'Step forward'}
                    </button>
                    <button
                      type="button"
                      className={`mc-btn mc-btn-sm ${autoRun ? 'mc-btn-primary' : ''}`}
                      disabled={missionFinished}
                      onClick={() => setAutoRun((v) => !v)}
                    >
                      {autoRun ? '■ Stop Auto-Run' : '▶ Auto-Run'}
                    </button>
                  </div>

                  <button
                    type="button"
                    className="mc-btn mc-btn-primary mc-btn-sm"
                    onClick={() => setDrawerOpen(true)}
                  >
                    Results
                  </button>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* 3. COLLAPSIBLE RIGHT STAGE PANE (Live Web AI Containers) */}
        {isRightOpen && (
          <section className="mc-stage-pane" aria-label="Live Stage">
            <div className="mc-pane-head">
              <span className="mc-pane-kicker">Live Stage</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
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
                <button
                  type="button"
                  className="mc-btn mc-btn-ghost mc-btn-sm"
                  onClick={toggleRightStage}
                  aria-label="Close Live Stage"
                >
                  ✕
                </button>
              </div>
            </div>

            <div className="mc-pane-body">
              {stageMode === 'grid' ? (
                <div className="mc-stage-grid">
                  {allSeats.map((seat) => (
                    <div
                      key={seat.id}
                      className="mc-stage-tile"
                      onClick={() => focusContainer(seat.id)}
                    >
                      <div className="mc-tile-chrome">
                        <div className="mc-tile-brand">
                          <span className="mc-provider-badge">{seat.provider.slice(0, 1)}</span>
                          <div style={{ minWidth: 0 }}>
                            <div className="mc-tile-title">{seat.name}</div>
                            <div className="mc-tile-url">{seat.url}</div>
                          </div>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          {seat.status !== 'needs_login' && (
                            <span className="mc-telemetry-badge">4/4 checks clear</span>
                          )}
                          <span className={`mc-dot mc-dot-${seat.status}`} />
                        </div>
                      </div>

                      <div className="mc-tile-viewport">
                        <div className="mc-staged-strip">
                          <strong>One Mind</strong> · {seat.stagedOverlay}
                        </div>

                        {isElectron ? (
                          <webview
                            className="mc-live-webview"
                            src={`https://${seat.url}`}
                            partition={`persist:container-${seat.id}`}
                          />
                        ) : seat.status === 'needs_login' ? (
                          <div className="mc-tile-login-gate">
                            <span>Sign in required in this isolated container.</span>
                            <button
                              type="button"
                              className="mc-btn mc-btn-sm"
                              onClick={(ev) => {
                                ev.stopPropagation();
                                enqueueNeed({
                                  id: `need-login-${seat.id}`,
                                  kind: 'login',
                                  label: `${seat.name} needs login`,
                                  seatId: seat.id
                                });
                              }}
                            >
                              Sign in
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
                          <span className="mc-provider-badge">
                            {focusedSeat.provider.slice(0, 1)}
                          </span>
                          <div style={{ minWidth: 0 }}>
                            <div className="mc-tile-title">
                              {focusedSeat.name}
                              {focusedSeat.assignedRole
                                ? ` · ${focusedSeat.assignedRole}`
                                : ' · Pool'}
                            </div>
                            <div className="mc-tile-url">
                              persist:container-{focusedSeat.id} · {focusedSeat.url}
                            </div>
                          </div>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          {focusedSeat.status !== 'needs_login' && (
                            <span className="mc-telemetry-badge">4/4 checks clear</span>
                          )}
                          <span className={`mc-dot mc-dot-${focusedSeat.status}`} />
                          <button
                            type="button"
                            className="mc-btn mc-btn-sm"
                            onClick={() => setStageMode('grid')}
                          >
                            Back to Grid
                          </button>
                        </div>
                      </div>

                      <div className="mc-tile-viewport">
                        <div className="mc-staged-strip">
                          <strong>One Mind</strong> · {focusedSeat.stagedOverlay}
                        </div>

                        {isElectron ? (
                          <webview
                            className="mc-live-webview"
                            src={`https://${focusedSeat.url}`}
                            partition={`persist:container-${focusedSeat.id}`}
                          />
                        ) : focusedSeat.status === 'needs_login' ? (
                          <div className="mc-tile-login-gate">
                            <span>Sign in required in this isolated container.</span>
                            <button
                              type="button"
                              className="mc-btn mc-btn-sm"
                              onClick={() =>
                                enqueueNeed({
                                  id: `need-login-${focusedSeat.id}`,
                                  kind: 'login',
                                  label: `${focusedSeat.name} needs login`,
                                  seatId: focusedSeat.id
                                })
                              }
                            >
                              Sign in
                            </button>
                          </div>
                        ) : (
                          <div className="mc-tile-output" style={{ fontSize: 13 }}>
                            {focusedSeat.livePreview}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>
        )}
      </div>

      {/* 4. ⌘K / Ctrl+K COMMAND PALETTE */}
      <CommandPalette
        open={isCmdkOpen}
        leftSidebarOpen={isLeftOpen}
        rightStageOpen={isRightOpen}
        planExpanded={planExpanded}
        onClose={() => setCmdkOpen(false)}
        onTogglePalette={() => setCmdkOpen(!isCmdkOpen)}
        onDispatchGoal={(goal) => dispatchGoal(goal)}
        onToggleLeftSidebar={toggleLeftSidebar}
        onToggleRightStage={toggleRightStage}
        onAddSeatPrompt={handleAddSeatFromPalette}
        onOpenResults={() => setDrawerOpen(true)}
        onTogglePlan={() => setPlanExpanded((v) => !v)}
        onRequestApprovalCheck={handleRequestApprovalCheck}
      />

      {/* 5. BOTTOM-CENTER FLOATING GLASS ACTION PILL */}
      <FloatingActionPill items={needsYou} onResolve={handleResolveNeed} />

      {/* 6. SLIDE-OVER RESULTS DRAWER */}
      <ResultsDrawer
        open={drawerOpen}
        mission={activeMission}
        onClose={() => setDrawerOpen(false)}
        onHandoffToBuild={handleHandoffToBuild}
        onSaveToKb={handleSaveToKb}
      />
    </div>
  );
}
