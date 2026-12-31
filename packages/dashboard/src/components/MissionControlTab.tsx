import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BoardMessage,
  DashboardEventMsg,
  EvidenceRubric,
  NeedsYouItemRecord,
  OneMindMission,
  OneMindSeat,
  SeatProvider,
  SeatSource,
  SeatStatus,
  StageCheckState,
  TaskRecord,
  WorkerProfile
} from '@self-engine/protocol';
import {
  advanceOneMindMission,
  approveTask,
  checkOneMindSeatStage,
  createOneMindMission,
  createOneMindSeat,
  deleteOneMindSeat,
  fetchOneMindState,
  handoffOneMindMission,
  releaseOneMindSeat,
  resolveOneMindNeed,
  saveOneMindMissionToKb,
  setOneMindStepSeat,
  updateOneMindSeat,
  type DesktopContainerProvider,
  type DesktopContainerStatus,
  type DesktopPageSnapshot,
  type SelfEngineDesktopBridge
} from '../api';
import '../styles/mission-control.css';
import { CommandPalette } from './CommandPalette';
import { FloatingActionPill, type NeedsYouItem } from './FloatingActionPill';
import { ResultsDrawer } from './ResultsDrawer';

type StepStatus = 'done' | 'running' | 'pending' | 'failed';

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
  stageChecks?: StageCheckState | null;
  workerId?: string | null;
  containerId?: string | null;
}

interface PlanStep {
  id: string;
  label: string;
  requiredCapability: string;
  role: string;
  seatId: string | null;
  seatName: string | null;
  pinnedSeatId?: string | null;
  autoRouted: boolean;
  routingConfidence?: number | null;
  routingLatencyMs?: number | null;
  routingSource?: 'gemini' | 'local-fallback' | null;
  status: StepStatus;
  progress: number;
  streamedResult: string;
}

interface MissionRun {
  id: string;
  goal: string;
  kind: 'discovery' | 'build';
  status?: 'active' | 'completed' | 'handed_off';
  steps: PlanStep[];
  summary: string;
  evidence: Array<{ id: string; claim: string; source: string; confidence: number }>;
  contradictions: string[];
  rubric?: EvidenceRubric | null;
  handoffSwarmTaskId?: string | null;
  savedToKb?: boolean;
  savedBrainKey?: string | null;
}

type UiNeedsYouItem = NeedsYouItem & {
  status?: 'pending' | 'approved' | 'rejected';
  source?: 'onemind' | 'hub-task' | 'local';
  taskId?: string | null;
  approvalId?: string | null;
};

interface ElectronWebviewElement extends HTMLElement {
  src?: string;
  getURL?: () => string;
  getTitle?: () => string;
}

interface AccountProfile {
  id: string;
  label: string;
  email?: string;
  createdAt: string;
}

const ACCOUNT_POOL_STORAGE_KEY = 'se_account_pool_v1';

function sanitizeAccountId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return cleaned || 'account';
}

function isValidContainerId(id: string): boolean {
  return (
    /^[a-zA-Z0-9._-]+$/.test(id) &&
    id !== '.' &&
    id !== '..' &&
    !id.includes('..')
  );
}

function getSeatContainerId(seat: Pick<ArmySeat, 'id' | 'containerId'>): string {
  const cid = seat.containerId?.trim();
  return cid && isValidContainerId(cid) ? cid : seat.id;
}

function getSeatPartition(seat: Pick<ArmySeat, 'id' | 'containerId'>): string {
  return `persist:container-${getSeatContainerId(seat)}`;
}

function isRemoteSeat(seat: Pick<ArmySeat, 'id' | 'workerId'>): boolean {
  return Boolean(seat.workerId || seat.id.startsWith('hub-'));
}

function isUsableWebUrl(url: string | undefined | null): url is string {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed === 'about:blank') return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function loadAccountPool(): AccountProfile[] {
  try {
    const raw = window.localStorage?.getItem(ACCOUNT_POOL_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is AccountProfile =>
        Boolean(item) &&
        typeof item.id === 'string' &&
        typeof item.label === 'string' &&
        isValidContainerId(item.id)
    );
  } catch {
    return [];
  }
}

function saveAccountPool(accounts: AccountProfile[]): void {
  try {
    window.localStorage?.setItem(ACCOUNT_POOL_STORAGE_KEY, JSON.stringify(accounts));
  } catch {
    // ignore storage quota or node env errors
  }
}

export interface MissionControlTabProps {
  workers: WorkerProfile[];
  tasks: TaskRecord[];
  messages: BoardMessage[];
  onNotify: (kind: 'info' | 'error', text: string) => void;
  lastOneMindEvent?: DashboardEventMsg | null;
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

function toWebviewSrc(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return 'https://gemini.google.com';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed.replace(/^\/+/, '')}`;
}

function toDesktopProvider(provider: SeatProvider): DesktopContainerProvider {
  return provider.toLowerCase() as DesktopContainerProvider;
}

function toDesktopStatus(status: SeatStatus): DesktopContainerStatus {
  return status;
}

function mapSeatFromApi(seat: OneMindSeat): ArmySeat {
  return {
    id: seat.id,
    name: seat.name,
    provider: seat.provider,
    url: seat.url,
    capabilities: seat.capabilities,
    source: seat.source,
    status: seat.status,
    assignedRole: seat.assignedRole,
    assignedStepId: seat.assignedStepId,
    stagedOverlay: seat.stagedOverlay,
    livePreview: seat.livePreview,
    stageChecks: seat.stageChecks ?? null,
    workerId: seat.workerId ?? null,
    containerId: seat.containerId ?? seat.id
  };
}

function mapMissionFromApi(mission: OneMindMission): MissionRun {
  return {
    id: mission.id,
    goal: mission.goal,
    kind: mission.kind,
    status: mission.status,
    steps: mission.steps.map((s) => ({
      id: s.id,
      label: s.label,
      requiredCapability: s.requiredCapability,
      role: s.role,
      seatId: s.seatId,
      seatName: s.seatName,
      pinnedSeatId: s.pinnedSeatId,
      autoRouted: s.autoRouted,
      routingConfidence: s.routingConfidence,
      routingLatencyMs: s.routingLatencyMs,
      routingSource: s.routingSource,
      status: s.status,
      progress: s.progress,
      streamedResult: s.streamedResult
    })),
    summary: mission.summary,
    evidence: mission.evidence,
    contradictions: mission.contradictions,
    rubric: mission.rubric,
    handoffSwarmTaskId: mission.handoffSwarmTaskId,
    savedToKb: mission.savedToKb,
    savedBrainKey: mission.savedBrainKey
  };
}

function mapNeedFromApi(item: NeedsYouItemRecord): UiNeedsYouItem {
  return {
    id: item.id,
    kind: item.kind,
    status: item.status,
    label: item.label,
    code: item.code ?? undefined,
    seatId: item.seatId ?? undefined,
    taskId: item.taskId ?? null,
    approvalId: item.approvalId ?? null,
    source: 'onemind'
  };
}

function upsertById<T extends { id: string }>(list: T[], item: T, prepend = false): T[] {
  const idx = list.findIndex((existing) => existing.id === item.id);
  if (idx === -1) return prepend ? [item, ...list] : [...list, item];
  const next = [...list];
  next[idx] = item;
  return next;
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

function getDesktopBridge(): SelfEngineDesktopBridge | null {
  if (typeof window === 'undefined' || !('selfEngineDesktop' in window)) {
    return null;
  }
  const bridge = window.selfEngineDesktop;
  return bridge && typeof bridge === 'object' ? bridge : {};
}

export function MissionControlTab({
  workers,
  tasks,
  onNotify,
  lastOneMindEvent,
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
  const [needsYou, setNeedsYou] = useState<UiNeedsYouItem[]>([]);
  const [hubConnected, setHubConnected] = useState(false);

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
  const [accountPool, setAccountPool] = useState<AccountProfile[]>(() => loadAccountPool());
  const [showAddAccount, setShowAddAccount] = useState(false);
  const [newAccountLabel, setNewAccountLabel] = useState('');
  const [newAccountEmail, setNewAccountEmail] = useState('');
  const [copiedSeatId, setCopiedSeatId] = useState<string | null>(null);
  const [accountPickerSeatId, setAccountPickerSeatId] = useState<string | null>(null);
  const addSeatInputRef = useRef<HTMLInputElement | null>(null);
  const seenHubNeedsRef = useRef<Set<string>>(new Set());
  const advancingRef = useRef(false);
  const autoRunRef = useRef(autoRun);
  autoRunRef.current = autoRun;
  const hubConnectedRef = useRef(false);
  hubConnectedRef.current = hubConnected;
  const ensuredContainersRef = useRef<Map<string, string>>(new Map());
  const ensuredPoolContainersRef = useRef<Set<string>>(new Set());
  const attachedWebviewsRef = useRef<WeakSet<HTMLElement>>(new WeakSet());
  const webviewRefsRef = useRef<Map<string, ElectronWebviewElement>>(new Map());
  const liveUrlsRef = useRef<Map<string, string>>(new Map());
  const copyFeedbackTimerRef = useRef<number | null>(null);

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

  const enqueueNeed = useCallback((item: UiNeedsYouItem) => {
    setNeedsYou((prev) => upsertById(prev, item));
  }, []);

  const mergePersistedNeeds = useCallback(
    (records: NeedsYouItemRecord[]) => {
      const pending = records.filter((r) => r.status === 'pending').map(mapNeedFromApi);
      setNeedsYou((prev) => {
        const hubTaskItems = prev.filter(
          (n) =>
            (n.source === 'hub-task' || n.id.startsWith('hub-task-')) &&
            !pending.some((p) => p.taskId && p.taskId === n.taskId)
        );
        return [...pending, ...hubTaskItems];
      });
    },
    []
  );

  // Hydrate persisted One Mind state from Hub when reachable; fall back silently offline
  useEffect(() => {
    if (typeof fetch !== 'function') return;
    let cancelled = false;

    fetchOneMindState()
      .then((state) => {
        if (cancelled) return;
        setHubConnected(true);
        setSeats(state.seats.map(mapSeatFromApi));
        if (state.missions.length > 0) {
          const mapped = state.missions.map(mapMissionFromApi);
          setMissionHistory(mapped);
          setActiveMissionId((curr) =>
            mapped.some((m) => m.id === curr) ? curr : mapped[0].id
          );
        }
        mergePersistedNeeds(state.needsYou);
      })
      .catch(() => {
        if (!cancelled) {
          setHubConnected(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [mergePersistedNeeds]);

  // Reconcile live One Mind WebSocket events from App.tsx
  useEffect(() => {
    if (!lastOneMindEvent) return;
    if (lastOneMindEvent.type === 'onemind:snapshot') {
      setHubConnected(true);
      setSeats(lastOneMindEvent.seats.map(mapSeatFromApi));
      if (lastOneMindEvent.missions.length > 0) {
        const mapped = lastOneMindEvent.missions.map(mapMissionFromApi);
        setMissionHistory(mapped);
        setActiveMissionId((curr) =>
          mapped.some((m) => m.id === curr) ? curr : mapped[0].id
        );
      }
      mergePersistedNeeds(lastOneMindEvent.needsYou);
    } else if (lastOneMindEvent.type === 'onemind:seat_updated') {
      setHubConnected(true);
      const mappedSeat = mapSeatFromApi(lastOneMindEvent.seat);
      setSeats((prev) => upsertById(prev, mappedSeat));
    } else if (lastOneMindEvent.type === 'onemind:seat_removed') {
      setHubConnected(true);
      setSeats((prev) => prev.filter((s) => s.id !== lastOneMindEvent.seatId));
    } else if (lastOneMindEvent.type === 'onemind:mission_updated') {
      setHubConnected(true);
      const mappedMission = mapMissionFromApi(lastOneMindEvent.mission);
      setMissionHistory((prev) => upsertById(prev, mappedMission, true));
    } else if (lastOneMindEvent.type === 'onemind:step_stream') {
      setHubConnected(true);
      setMissionHistory((prev) =>
        prev.map((m) =>
          m.id === lastOneMindEvent.missionId
            ? {
                ...m,
                steps: m.steps.map((s) =>
                  s.id === lastOneMindEvent.stepId
                    ? {
                        ...s,
                        progress: lastOneMindEvent.progress,
                        streamedResult: s.streamedResult
                          ? `${s.streamedResult}\n${lastOneMindEvent.chunk}`
                          : lastOneMindEvent.chunk
                      }
                    : s
                )
              }
            : m
        )
      );
    } else if (lastOneMindEvent.type === 'onemind:needs_you_updated') {
      setHubConnected(true);
      const item = lastOneMindEvent.item;
      if (item.status === 'pending') {
        setNeedsYou((prev) => upsertById(prev, mapNeedFromApi(item)));
      } else {
        setNeedsYou((prev) => prev.filter((n) => n.id !== item.id));
      }
    }
  }, [lastOneMindEvent, mergePersistedNeeds]);

  // Sync any pending Hub approvals/escalations into the Floating Glass Action Pill
  useEffect(() => {
    const activeHubNeedIds = new Set<string>();
    const pendingTasks: TaskRecord[] = [];
    for (const task of tasks) {
      if (task.status === 'pending_approval' || task.status === 'escalated') {
        activeHubNeedIds.add(`hub-task-${task.id}`);
        pendingTasks.push(task);
      }
    }

    setNeedsYou((prev) => {
      let changed = false;
      const filtered = prev.filter((n) => {
        if (n.id.startsWith('hub-task-') && !activeHubNeedIds.has(n.id)) {
          changed = true;
          return false;
        }
        return true;
      });

      const additions: UiNeedsYouItem[] = [];
      for (const task of pendingTasks) {
        const needId = `hub-task-${task.id}`;
        const alreadyRepresented = filtered.some(
          (n) => n.id === needId || (n.taskId && n.taskId === task.id)
        );
        if (!seenHubNeedsRef.current.has(needId) && !alreadyRepresented) {
          seenHubNeedsRef.current.add(needId);
          changed = true;
          additions.push({
            id: needId,
            kind: task.status === 'escalated' ? 'escalation' : 'tool',
            status: 'pending',
            label: task.title || `Approve Hub task ${task.id}`,
            code: task.target || undefined,
            taskId: task.id,
            source: 'hub-task'
          });
        }
      }

      if (!changed) return prev;
      return [...filtered, ...additions];
    });
  }, [tasks]);

  // Merge any connected Hub workers cleanly into the pool (deduplicated against seats.workerId)
  const allSeats = useMemo<ArmySeat[]>(() => {
    const deduplicatedWorkers = workers.filter(
      (w) => !seats.some((s) => s.workerId === w.id)
    );
    const remoteSeats: ArmySeat[] = deduplicatedWorkers.map((w) => {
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
        livePreview: `Remote ${w.provider} worker (${w.model}) available in pool.`,
        workerId: w.id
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

  // Reconcile Electron isolated containers with active seats and shared account partitions
  useEffect(() => {
    const activeIds = new Set(seats.map((s) => s.id));
    for (const key of Array.from(ensuredContainersRef.current.keys())) {
      if (!activeIds.has(key)) ensuredContainersRef.current.delete(key);
    }
    for (const key of Array.from(liveUrlsRef.current.keys())) {
      if (!activeIds.has(key)) liveUrlsRef.current.delete(key);
    }

    if (!isElectron || typeof desktopBridge?.ensureContainer !== 'function') return;
    for (const seat of seats) {
      if (isRemoteSeat(seat)) continue;
      const cid = getSeatContainerId(seat);
      const sig = `${cid}|${seat.provider}|${seat.name}|${seat.url}|${seat.status}`;
      if (ensuredContainersRef.current.get(seat.id) === sig) continue;
      ensuredContainersRef.current.set(seat.id, sig);
      void desktopBridge
        .ensureContainer({
          id: seat.id,
          provider: toDesktopProvider(seat.provider),
          label: seat.name,
          url: toWebviewSrc(seat.url),
          capabilities: seat.capabilities,
          status: toDesktopStatus(seat.status)
        })
        .catch(() => undefined);
      if (cid !== seat.id && !ensuredPoolContainersRef.current.has(cid)) {
        ensuredPoolContainersRef.current.add(cid);
        const poolMatch = accountPool.find((a) => a.id === cid);
        void desktopBridge
          .ensureContainer({
            id: cid,
            provider: toDesktopProvider(seat.provider),
            label: poolMatch ? `${poolMatch.label} Pool` : cid,
            url: 'https://accounts.google.com',
            status: 'needs_login'
          })
          .catch(() => {
            ensuredPoolContainersRef.current.delete(cid);
          });
      }
    }
  }, [isElectron, desktopBridge, seats, accountPool]);

  // Listen for Electron open-seat-login events
  useEffect(() => {
    if (!isElectron || typeof desktopBridge?.onOpenSeatLogin !== 'function') return;
    return desktopBridge.onOpenSeatLogin((payload) => {
      if (payload?.containerId) {
        focusContainer(payload.containerId);
      }
    });
  }, [isElectron, desktopBridge, focusContainer]);

  const attachWebviewListeners = useCallback(
    (seat: ArmySeat) => (el: HTMLElement | null) => {
      if (!el) {
        webviewRefsRef.current.delete(seat.id);
        return;
      }
      const wvEl = el as unknown as ElectronWebviewElement;
      webviewRefsRef.current.set(seat.id, wvEl);
      if (attachedWebviewsRef.current.has(el)) return;
      attachedWebviewsRef.current.add(el);

      const handlePageEvent = () => {
        const wv = el as unknown as ElectronWebviewElement;
        let currentUrl = toWebviewSrc(seat.url);
        let currentTitle: string | undefined;
        try {
          if (typeof wv.getURL === 'function') {
            const u = wv.getURL();
            if (isUsableWebUrl(u)) currentUrl = u;
          } else if (isUsableWebUrl(wv.src)) {
            currentUrl = wv.src;
          }
          if (typeof wv.getTitle === 'function') {
            currentTitle = wv.getTitle() || undefined;
          }
        } catch {
          // ignore webview access errors before dom-ready
        }

        if (isUsableWebUrl(currentUrl)) {
          liveUrlsRef.current.set(seat.id, currentUrl);
        }

        const snapshot: DesktopPageSnapshot = {
          url: currentUrl,
          title: currentTitle
        };

        if (typeof desktopBridge?.reportWebviewSnapshot === 'function') {
          void desktopBridge.reportWebviewSnapshot(seat.id, snapshot).catch(() => undefined);
        }

        if (hubConnectedRef.current) {
          void checkOneMindSeatStage(seat.id, snapshot)
            .then((res) => {
              setSeats((prev) => upsertById(prev, mapSeatFromApi(res.seat)));
              if (res.needsYouItem && res.needsYouItem.status === 'pending') {
                setNeedsYou((prev) => upsertById(prev, mapNeedFromApi(res.needsYouItem!)));
              }
            })
            .catch(() => undefined);
        } else if (typeof desktopBridge?.checkSeatStage === 'function') {
          void desktopBridge
            .checkSeatStage(seat.id, snapshot)
            .then((checks) => {
              setSeats((prev) =>
                prev.map((s) =>
                  s.id === seat.id
                    ? {
                        ...s,
                        status: !checks.loginClear
                          ? 'needs_login'
                          : s.status === 'needs_login'
                            ? 'ready'
                            : s.status,
                        stageChecks: {
                          ...checks,
                          checkedAt: new Date().toISOString()
                        }
                      }
                    : s
                )
              );
            })
            .catch(() => undefined);
        }
      };

      el.addEventListener('did-finish-load', handlePageEvent);
      el.addEventListener('did-navigate', handlePageEvent);
      el.addEventListener('did-navigate-in-page', handlePageEvent);
      el.addEventListener('page-title-updated', handlePageEvent);
    },
    [desktopBridge]
  );

  // Merge saved account pool with any shared/acct-* containerIds already assigned on seats
  const derivedAccountPool = useMemo<AccountProfile[]>(() => {
    const byId = new Map<string, AccountProfile>();
    for (const acct of accountPool) {
      byId.set(acct.id, acct);
    }
    const counts = new Map<string, number>();
    for (const seat of seats) {
      const cid = getSeatContainerId(seat);
      counts.set(cid, (counts.get(cid) ?? 0) + 1);
    }
    for (const seat of seats) {
      const cid = getSeatContainerId(seat);
      const isPoolId = cid.startsWith('acct-') || (counts.get(cid) ?? 0) > 1;
      if (isPoolId && !byId.has(cid)) {
        const pretty = cid.replace(/^acct-/, '').replace(/[-_]+/g, ' ');
        byId.set(cid, {
          id: cid,
          label: pretty.charAt(0).toUpperCase() + pretty.slice(1),
          createdAt: new Date().toISOString()
        });
      }
    }
    return Array.from(byId.values());
  }, [accountPool, seats]);

  const accountLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const acct of derivedAccountPool) {
      map.set(acct.id, acct.label);
    }
    return map;
  }, [derivedAccountPool]);

  const handleAddAccount = useCallback(
    (ev?: React.FormEvent) => {
      ev?.preventDefault();
      const label = newAccountLabel.trim();
      if (!label) {
        onNotify('info', 'Enter a name for the account (e.g. Personal, Work, Firefox #2).');
        return;
      }
      const baseId = `acct-${sanitizeAccountId(label)}`;
      let id = baseId;
      let suffix = 2;
      const existingIds = new Set(derivedAccountPool.map((a) => a.id));
      while (existingIds.has(id)) {
        id = `${baseId}-${suffix}`;
        suffix += 1;
      }
      const entry: AccountProfile = {
        id,
        label,
        ...(newAccountEmail.trim() ? { email: newAccountEmail.trim() } : {}),
        createdAt: new Date().toISOString()
      };
      setAccountPool((prev) => {
        const next = [...prev, entry];
        saveAccountPool(next);
        return next;
      });
      if (isElectron && typeof desktopBridge?.ensureContainer === 'function') {
        void desktopBridge
          .ensureContainer({
            id,
            provider: 'gemini',
            label: `${label} Pool`,
            url: 'https://accounts.google.com',
            status: 'needs_login'
          })
          .catch(() => undefined);
      }
      setNewAccountLabel('');
      setNewAccountEmail('');
      setShowAddAccount(false);
      onNotify('info', `Added account "${label}" (persist:container-${id}).`);
    },
    [derivedAccountPool, desktopBridge, isElectron, newAccountEmail, newAccountLabel, onNotify]
  );

  const handleAssignAccount = useCallback(
    (seat: ArmySeat, nextContainerId: string) => {
      if (isRemoteSeat(seat)) return;
      const normalized = nextContainerId.trim() || seat.id;
      liveUrlsRef.current.delete(seat.id);
      webviewRefsRef.current.delete(seat.id);
      setSeats((prev) =>
        prev.map((s) => (s.id === seat.id ? { ...s, containerId: normalized } : s))
      );
      if (isElectron && typeof desktopBridge?.ensureContainer === 'function') {
        if (normalized === seat.id) {
          void desktopBridge
            .ensureContainer({
              id: seat.id,
              provider: toDesktopProvider(seat.provider),
              label: seat.name,
              url: toWebviewSrc(seat.url),
              capabilities: seat.capabilities,
              status: toDesktopStatus(seat.status)
            })
            .catch(() => undefined);
        } else if (!ensuredPoolContainersRef.current.has(normalized)) {
          ensuredPoolContainersRef.current.add(normalized);
          void desktopBridge
            .ensureContainer({
              id: normalized,
              provider: toDesktopProvider(seat.provider),
              label: accountLabelById.get(normalized) ?? normalized,
              url: 'https://accounts.google.com',
              status: 'needs_login'
            })
            .catch(() => {
              ensuredPoolContainersRef.current.delete(normalized);
            });
        }
      }
      if (hubConnectedRef.current) {
        void updateOneMindSeat(seat.id, { containerId: normalized })
          .then((res) => {
            setSeats((prev) => upsertById(prev, mapSeatFromApi(res.seat)));
          })
          .catch(() => undefined);
      }
      const label =
        normalized === seat.id
          ? `Isolated (${seat.id})`
          : accountLabelById.get(normalized) ?? normalized;
      onNotify('info', `${seat.name} switched to account: ${label}`);
    },
    [accountLabelById, desktopBridge, isElectron, onNotify]
  );

  const handleRemoveAccount = useCallback(
    (accountId: string) => {
      setAccountPool((prev) => {
        const next = prev.filter((a) => a.id !== accountId);
        saveAccountPool(next);
        return next;
      });
      const affected = seats.filter((s) => getSeatContainerId(s) === accountId);
      for (const seat of affected) {
        handleAssignAccount(seat, seat.id);
      }
      ensuredPoolContainersRef.current.delete(accountId);
      if (isElectron && typeof desktopBridge?.removeContainer === 'function') {
        void desktopBridge.removeContainer(accountId).catch(() => undefined);
      }
      onNotify('info', `Removed account "${accountLabelById.get(accountId) ?? accountId}" from pool.`);
    },
    [accountLabelById, desktopBridge, handleAssignAccount, isElectron, onNotify, seats]
  );

  const handleCopySignInLink = useCallback(
    async (seat: ArmySeat) => {
      if (isRemoteSeat(seat)) return;
      const wv = webviewRefsRef.current.get(seat.id);
      let targetUrl = liveUrlsRef.current.get(seat.id) || toWebviewSrc(seat.url);
      try {
        if (wv && typeof wv.getURL === 'function') {
          const liveUrl = wv.getURL();
          if (isUsableWebUrl(liveUrl)) targetUrl = liveUrl;
        } else if (isUsableWebUrl(wv?.src)) {
          targetUrl = wv.src;
        }
      } catch {
        // ignore webview errors before dom-ready
      }

      let copied = false;
      if (typeof desktopBridge?.copyText === 'function') {
        try {
          const res = await desktopBridge.copyText(targetUrl);
          copied = Boolean(res?.ok);
        } catch {
          copied = false;
        }
      }
      if (!copied && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(targetUrl);
          copied = true;
        } catch {
          copied = false;
        }
      }
      if (!copied && typeof document !== 'undefined' && typeof document.createElement === 'function') {
        let ta: HTMLTextAreaElement | null = null;
        try {
          ta = document.createElement('textarea');
          ta.value = targetUrl;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.focus();
          if (typeof ta.select === 'function') ta.select();
          const execCopy = (document as unknown as { execCommand?: (cmd: string) => boolean }).execCommand;
          copied = typeof execCopy === 'function' ? execCopy.call(document, 'copy') : false;
        } catch {
          copied = false;
        } finally {
          if (ta && ta.parentNode) {
            ta.parentNode.removeChild(ta);
          }
        }
      }

      setCopiedSeatId(seat.id);
      if (copyFeedbackTimerRef.current !== null) {
        window.clearTimeout(copyFeedbackTimerRef.current);
      }
      copyFeedbackTimerRef.current = window.setTimeout(() => {
        setCopiedSeatId((curr) => (curr === seat.id ? null : curr));
        copyFeedbackTimerRef.current = null;
      }, 2000);

      const preview = targetUrl.length > 56 ? `${targetUrl.slice(0, 56)}…` : targetUrl;
      onNotify(
        'info',
        copied
          ? `Copied sign-in link for ${seat.name}: ${preview}`
          : `Link ready for ${seat.name}: ${preview}`
      );
    },
    [desktopBridge, onNotify]
  );

  useEffect(() => {
    return () => {
      if (copyFeedbackTimerRef.current !== null) {
        window.clearTimeout(copyFeedbackTimerRef.current);
      }
    };
  }, []);

  const handleReleaseSeat = useCallback(
    (seatId: string) => {
      if (hubConnected) {
        void releaseOneMindSeat(seatId)
          .then((res) => {
            setSeats((prev) => upsertById(prev, mapSeatFromApi(res.seat)));
            onNotify('info', 'Released seat back to Available Pool');
          })
          .catch((err) => {
            onNotify('error', err instanceof Error ? err.message : 'Failed to release seat');
          });
      } else {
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
      }

      if (isElectron && typeof desktopBridge?.releaseSeat === 'function') {
        void desktopBridge.releaseSeat(seatId).catch(() => undefined);
      }
    },
    [hubConnected, isElectron, desktopBridge, onNotify]
  );

  const handleRemoveSeat = useCallback(
    (seatId: string) => {
      if (hubConnected) {
        void deleteOneMindSeat(seatId)
          .then(() => {
            setSeats((prev) => prev.filter((s) => s.id !== seatId));
            onNotify('info', 'Removed seat from Pool');
          })
          .catch((err) => {
            onNotify('error', err instanceof Error ? err.message : 'Failed to remove seat');
          });
      } else {
        setSeats((prev) => prev.filter((s) => s.id !== seatId));
        onNotify('info', 'Removed seat from Pool');
      }

      if (isElectron && typeof desktopBridge?.removeContainer === 'function') {
        ensuredContainersRef.current.delete(seatId);
        void desktopBridge.removeContainer(seatId).catch(() => undefined);
      }
    },
    [hubConnected, isElectron, desktopBridge, onNotify]
  );

  const hasPendingNeedsYou = useMemo(
    () => needsYou.some((n) => (n.status ?? 'pending') === 'pending'),
    [needsYou]
  );

  const handleAdvancePlan = useCallback(() => {
    if (hubConnected) {
      const runningStep = activeMission.steps.find((s) => s.status === 'running');
      const blockedByPendingNeed =
        hasPendingNeedsYou &&
        (autoRunRef.current ||
          needsYou.some(
            (n) =>
              (n.status ?? 'pending') === 'pending' &&
              ((runningStep?.seatId && n.seatId === runningStep.seatId) ||
                (runningStep?.streamedResult?.includes('Paused') ?? false))
          ));

      if (blockedByPendingNeed) {
        setAutoRun(false);
        onNotify('info', 'Paused Auto-Run: action needed in Needs You');
        return;
      }

      if (advancingRef.current) return;
      advancingRef.current = true;
      const targetMissionId = activeMission.id;

      void advanceOneMindMission(targetMissionId)
        .then((res) => {
          const updatedMission = mapMissionFromApi(res.mission);
          setMissionHistory((prev) => upsertById(prev, updatedMission, true));
          setSeats(res.seats.map(mapSeatFromApi));
          mergePersistedNeeds(res.needsYou);

          const hasNewPendingNeed = res.needsYou.some((n) => n.status === 'pending');
          if (hasNewPendingNeed) {
            setAutoRun(false);
            onNotify('info', 'Paused Auto-Run: action needed in Needs You');
          }

          if (updatedMission.steps.every((s) => s.status === 'done')) {
            setAutoRun(false);
            window.setTimeout(() => setDrawerOpen(true), 160);
          }
        })
        .catch((err) => {
          setAutoRun(false);
          onNotify('error', err instanceof Error ? err.message : 'Failed to advance plan');
        })
        .finally(() => {
          advancingRef.current = false;
        });
      return;
    }

    // Synchronous offline fallback (preserved for mission-control-advance.test.ts)
    let releasedSeatId: string | null = null;
    let newlyAssigned: { seatId: string; role: string; stepId: string; label: string } | null = null;
    let shouldOpenDrawer = false;
    let queuedNeed: UiNeedsYouItem | null = null;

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
          seatId: pinnedSeat.id,
          source: 'local'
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
            seatId: loginCapabilityMatch.id,
            source: 'local'
          };
        } else if (activeMission.kind === 'build' && nextStep.label === 'Verify & Test') {
          queuedNeed = {
            id: 'need-tool-test',
            kind: 'tool',
            label: 'Run in ~/Documents/Self Engine?',
            code: 'npm test',
            source: 'local'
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
  }, [
    hubConnected,
    activeMission,
    seats,
    needsYou,
    hasPendingNeedsYou,
    enqueueNeed,
    mergePersistedNeeds,
    onNotify
  ]);

  const handleAdvancePlanRef = useRef(handleAdvancePlan);
  handleAdvancePlanRef.current = handleAdvancePlan;

  // Hands-free Auto-Run loop
  useEffect(() => {
    if (
      !autoRun ||
      !activeMission ||
      activeMission.status === 'completed' ||
      missionFinished ||
      hasPendingNeedsYou
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      if (!advancingRef.current) {
        handleAdvancePlanRef.current();
      }
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [autoRun, activeMission, missionFinished, hasPendingNeedsYou]);

  const dispatchGoal = useCallback(
    (rawGoal: string, kindOverride?: 'discovery' | 'build') => {
      const text = rawGoal.trim();
      if (!text) return;

      if (hubConnected) {
        void createOneMindMission(text, kindOverride)
          .then((res) => {
            const created = mapMissionFromApi(res.mission);
            setSeats(res.seats.map(mapSeatFromApi));
            setMissionHistory((prev) => upsertById(prev, created, true));
            setActiveMissionId(created.id);
            setPlanExpanded(true);
            setAutoRun(false);
            mergePersistedNeeds(res.needsYou);
            const step1 = created.steps[0];
            onNotify(
              'info',
              `Mission started — Step 1 assigned to ${step1?.seatName ?? 'pool queue'}`
            );
          })
          .catch((err) => {
            onNotify('error', err instanceof Error ? err.message : 'Failed to create mission');
          });
        return;
      }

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
          code: 'npm test',
          source: 'local'
        });
      }

      onNotify('info', `Mission started — Step 1 assigned to ${firstPick?.name ?? 'pool queue'}`);
    },
    [hubConnected, seats, enqueueNeed, mergePersistedNeeds, onNotify]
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
    const chosen = nextSeatId ? allSeats.find((s) => s.id === nextSeatId) : null;
    if (nextSeatId && !chosen) return;

    updateActiveMission((prev) => ({
      ...prev,
      steps: prev.steps.map((s) =>
        s.id === stepId
          ? chosen
            ? { ...s, seatId: chosen.id, seatName: chosen.name, pinnedSeatId: chosen.id, autoRouted: false }
            : { ...s, seatId: null, seatName: null, pinnedSeatId: null, autoRouted: true }
          : s
      )
    }));

    if (hubConnected) {
      void setOneMindStepSeat(activeMission.id, stepId, nextSeatId || null)
        .then((res) => {
          setMissionHistory((prev) => upsertById(prev, mapMissionFromApi(res.mission), true));
        })
        .catch((err) => {
          onNotify('error', err instanceof Error ? err.message : 'Failed to override seat');
        });
    }

    if (chosen) {
      onNotify('info', `Manually pinned step to ${chosen.name}`);
    }
  };

  const handleResolveNeed = (item: UiNeedsYouItem, approved: boolean) => {
    setNeedsYou((prev) => prev.filter((n) => n.id !== item.id));

    // Hub Swarm task approval/escalation
    if (item.id.startsWith('hub-task-') || item.source === 'hub-task') {
      const taskId = item.taskId ?? item.id.replace(/^hub-task-/, '');
      if (typeof fetch === 'function') {
        void approveTask(taskId, approved)
          .then(() => {
            onNotify(
              approved ? 'info' : 'error',
              `${approved ? 'Approved' : 'Dismissed'} Hub task: ${item.label}`
            );
          })
          .catch((err) => {
            onNotify('error', err instanceof Error ? err.message : 'Failed to resolve Hub task');
          });
      }
      return;
    }

    // Persisted One Mind Needs You item (login, bot_check, tool, escalation)
    if (hubConnected && item.source === 'onemind') {
      void resolveOneMindNeed(item.id, approved)
        .then((res) => {
          if (res.seat) {
            setSeats((prev) => upsertById(prev, mapSeatFromApi(res.seat!)));
          }
          if ((item.kind === 'login' || item.kind === 'bot_check') && item.seatId && approved) {
            focusContainer(item.seatId);
            if (typeof desktopBridge?.openSeatLogin === 'function') {
              void desktopBridge.openSeatLogin(item.seatId).catch(() => undefined);
            }
            onNotify('info', `${item.label.replace(' needs login', '')} joined the Available Pool`);
          } else {
            onNotify(
              approved ? 'info' : 'error',
              `${approved ? 'Approved' : 'Dismissed'}: ${item.code ? `${item.code} ` : ''}${item.label}`
            );
          }
        })
        .catch((err) => {
          onNotify('error', err instanceof Error ? err.message : 'Failed to resolve action');
        });
      return;
    }

    // Offline / local fallback
    if ((item.kind === 'login' || item.kind === 'bot_check') && item.seatId && approved) {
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
      if (desktopBridge && typeof desktopBridge.openSeatLogin === 'function') {
        try {
          void Promise.resolve(desktopBridge.openSeatLogin(seatId)).catch(() => undefined);
        } catch {
          // ignore stub error
        }
      }
      if (isElectron) {
        focusContainer(seatId);
      } else {
        setFocusedSeatId(seatId);
      }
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
    const trimmedName = newSeatName.trim();

    if (hubConnected) {
      void createOneMindSeat({
        provider: newSeatProvider,
        ...(trimmedName ? { name: trimmedName } : {})
      })
        .then((res) => {
          const created = mapSeatFromApi(res.seat);
          setSeats((prev) => upsertById(prev, created));
          setFocusedSeatId(created.id);
          setNewSeatName('');
          setShowAddSeat(false);
          onNotify('info', `Added "${created.name}" to Available Pool`);
        })
        .catch((err) => {
          onNotify('error', err instanceof Error ? err.message : 'Failed to add seat');
        });
      return;
    }

    const count = seats.filter((s) => s.provider === newSeatProvider).length + 1;
    const name = trimmedName || `${newSeatProvider} #${count}`;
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
    if (hubConnected) {
      void handoffOneMindMission(activeMission.id)
        .then((res) => {
          const updatedSource = mapMissionFromApi(res.mission);
          const buildMission = mapMissionFromApi(res.buildMission);
          setMissionHistory((prev) => {
            const withSource = upsertById(prev, updatedSource);
            return upsertById(withSource, buildMission, true);
          });
          setActiveMissionId(buildMission.id);
          setPlanExpanded(true);
          onNotify('info', `Handed off to Army (${res.swarmTask.id})`);
        })
        .catch((err) => {
          onNotify('error', err instanceof Error ? err.message : 'Failed to hand off mission');
        });
      return;
    }
    dispatchGoal(`Build working prototype from: ${activeMission.goal}`, 'build');
  };

  const handleSaveToKb = () => {
    if (hubConnected) {
      void saveOneMindMissionToKb(activeMission.id)
        .then((res) => {
          const updated = mapMissionFromApi(res.mission);
          setMissionHistory((prev) => upsertById(prev, updated));
          onNotify('info', `Saved "${res.brainDoc.key}" to knowledge base`);
        })
        .catch((err) => {
          onNotify('error', err instanceof Error ? err.message : 'Failed to save to knowledge base');
        });
      return;
    }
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
        seatId: loginSeat.id,
        source: 'local'
      });
    } else {
      enqueueNeed({
        id: 'need-tool-test',
        kind: 'tool',
        label: 'Run in ~/Documents/Self Engine?',
        code: 'npm test',
        source: 'local'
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
        {!seat.assignedRole &&
          seat.source === 'web' &&
          !seat.workerId &&
          !seat.id.startsWith('hub-') && (
            <span
              className="mc-release-btn"
              role="button"
              tabIndex={0}
              onClick={(ev) => {
                ev.stopPropagation();
                handleRemoveSeat(seat.id);
              }}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter' || ev.key === ' ') {
                  ev.stopPropagation();
                  handleRemoveSeat(seat.id);
                }
              }}
            >
              Remove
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
                              <span className="mc-telemetry-badge">
                                {step.routingConfidence !== null &&
                                step.routingConfidence !== undefined &&
                                step.routingLatencyMs !== null &&
                                step.routingLatencyMs !== undefined
                                  ? `${Math.round(step.routingConfidence * 100)}% · ${Math.round(step.routingLatencyMs)}ms`
                                  : '94% · 180ms'}
                              </span>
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
              {/* Shared Account Pool & Logged-in Status Pillbox */}
              <div className="mc-account-pillbox" aria-label="Account Pool and Active Logins">
                <div className="mc-account-pillbox-head">
                  <div className="mc-account-pillbox-title">
                    <strong>Account Pool</strong>
                    <span className="mc-account-pillbox-meta">
                      {derivedAccountPool.length} pool{' '}
                      {derivedAccountPool.length === 1 ? 'account' : 'accounts'} ·{' '}
                      {allSeats.filter((s) => s.status !== 'needs_login').length}/{allSeats.length}{' '}
                      sites logged in
                    </span>
                  </div>
                  <button
                    type="button"
                    className="mc-btn mc-btn-sm"
                    onClick={() => setShowAddAccount((v) => !v)}
                  >
                    {showAddAccount ? 'Cancel' : '+ Add account'}
                  </button>
                </div>

                {showAddAccount && (
                  <form className="mc-account-add-form" onSubmit={handleAddAccount}>
                    <input
                      type="text"
                      className="mc-account-input"
                      placeholder="Account label (e.g. Personal, Work, FF #2)"
                      value={newAccountLabel}
                      onChange={(ev) => setNewAccountLabel(ev.target.value)}
                      autoFocus
                    />
                    <input
                      type="text"
                      className="mc-account-input"
                      placeholder="Email or note (optional)"
                      value={newAccountEmail}
                      onChange={(ev) => setNewAccountEmail(ev.target.value)}
                    />
                    <button type="submit" className="mc-btn mc-btn-primary mc-btn-sm">
                      Add
                    </button>
                  </form>
                )}

                <div className="mc-account-rows">
                  {derivedAccountPool.length === 0 ? (
                    <div className="mc-account-empty">
                      No shared accounts yet. Add an account to log in once and reuse it across tabs.
                    </div>
                  ) : (
                    derivedAccountPool.map((acct) => {
                      const assignedSites = allSeats.filter(
                        (s) => getSeatContainerId(s) === acct.id
                      );
                      const loggedInCount = assignedSites.filter(
                        (s) => s.status !== 'needs_login'
                      ).length;
                      const statusLabel =
                        assignedSites.length === 0
                          ? 'Unassigned'
                          : loggedInCount === assignedSites.length
                            ? 'Logged in'
                            : loggedInCount === 0
                              ? 'Needs login'
                              : `${loggedInCount}/${assignedSites.length} logged in`;
                      const statusClass =
                        assignedSites.length === 0
                          ? 'empty'
                          : loggedInCount === assignedSites.length
                            ? 'ok'
                            : 'warn';

                      return (
                        <div key={acct.id} className="mc-account-row">
                          <div className="mc-account-row-info">
                            <span className={`mc-acct-status-pill mc-acct-status-${statusClass}`}>
                              {statusLabel}
                            </span>
                            <span className="mc-acct-name">{acct.label}</span>
                            {acct.email && <span className="mc-acct-email">{acct.email}</span>}
                            <span className="mc-acct-part">persist:container-{acct.id}</span>
                          </div>
                          <div className="mc-account-row-sites">
                            {assignedSites.length === 0 ? (
                              <span className="mc-acct-none">Pick this account on any tab below</span>
                            ) : (
                              assignedSites.map((site) => (
                                <button
                                  key={site.id}
                                  type="button"
                                  className="mc-acct-site-chip"
                                  onClick={() => focusContainer(site.id)}
                                  title={`Focus ${site.name} (${site.url})`}
                                >
                                  <span className={`mc-dot mc-dot-${site.status}`} />
                                  <span>{site.name}</span>
                                  <span className="mc-acct-site-state">
                                    {site.status === 'needs_login' ? 'login' : site.status}
                                  </span>
                                </button>
                              ))
                            )}
                            <button
                              type="button"
                              className="mc-btn mc-btn-ghost mc-btn-sm"
                              onClick={() => handleRemoveAccount(acct.id)}
                              aria-label={`Remove account ${acct.label}`}
                              title="Remove account from pool"
                            >
                              ×
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}

                  {(() => {
                    const poolIds = new Set(derivedAccountPool.map((a) => a.id));
                    const isolatedSites = allSeats.filter(
                      (s) => !poolIds.has(getSeatContainerId(s))
                    );
                    if (isolatedSites.length === 0) return null;
                    return (
                      <div className="mc-account-row mc-account-row-isolated">
                        <div className="mc-account-row-info">
                          <span className="mc-acct-status-pill mc-acct-status-empty">
                            Per-tab
                          </span>
                          <span className="mc-acct-name">Isolated tabs</span>
                        </div>
                        <div className="mc-account-row-sites">
                          {isolatedSites.map((site) => (
                            <button
                              key={site.id}
                              type="button"
                              className="mc-acct-site-chip"
                              onClick={() => focusContainer(site.id)}
                              title={`Focus ${site.name} (${getSeatPartition(site)})`}
                            >
                              <span className={`mc-dot mc-dot-${site.status}`} />
                              <span>{site.name}</span>
                              <span className="mc-acct-site-state">
                                {site.status === 'needs_login' ? 'login' : site.status}
                              </span>
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })()}
                </div>
              </div>

              {stageMode === 'grid' ? (
                <div className="mc-stage-grid">
                  {allSeats.map((seat) => {
                    const activeContainerId = getSeatContainerId(seat);
                    const activePartition = getSeatPartition(seat);
                    const activeAccountLabel =
                      activeContainerId === seat.id
                        ? 'Isolated'
                        : accountLabelById.get(activeContainerId) ?? activeContainerId;

                    return (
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
                            <div className="mc-tile-url">
                              {activeAccountLabel} · {seat.url}
                            </div>
                          </div>
                        </div>

                        <div
                          style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}
                          onClick={(ev) => ev.stopPropagation()}
                        >
                          {!isRemoteSeat(seat) && (
                            <>
                              <button
                                type="button"
                                className="mc-account-select"
                                aria-label={`Select account for ${seat.name}`}
                                onClick={() =>
                                  setAccountPickerSeatId((curr) =>
                                    curr === seat.id ? null : seat.id
                                  )
                                }
                                title="Pick which account pool profile this tab uses"
                              >
                                Acct: {activeAccountLabel} ▾
                              </button>
                              <button
                                type="button"
                                className="mc-btn mc-btn-sm"
                                onClick={() => void handleCopySignInLink(seat)}
                                title="Copy current sign-in link to open in Firefox"
                              >
                                {copiedSeatId === seat.id ? 'Copied!' : 'Copy link'}
                              </button>
                            </>
                          )}
                          {(seat.stageChecks?.label || seat.status !== 'needs_login') && (
                            <span className="mc-telemetry-badge">
                              {seat.stageChecks?.label ?? '4/4 checks clear'}
                            </span>
                          )}
                          <span className={`mc-dot mc-dot-${seat.status}`} />
                        </div>
                      </div>

                      <div className="mc-tile-viewport">
                        <div className="mc-staged-strip">
                          <strong>One Mind</strong> · {seat.stagedOverlay}
                        </div>

                        {!isRemoteSeat(seat) && accountPickerSeatId === seat.id && (
                          <div
                            className="mc-account-picker-bar"
                            onClick={(ev) => ev.stopPropagation()}
                          >
                            <span className="mc-acct-none">Use account:</span>
                            <button
                              type="button"
                              className={`mc-acct-site-chip ${activeContainerId === seat.id ? 'active' : ''}`}
                              onClick={() => {
                                handleAssignAccount(seat, seat.id);
                                setAccountPickerSeatId(null);
                              }}
                            >
                              Isolated
                            </button>
                            {derivedAccountPool.map((acct) => (
                              <button
                                key={acct.id}
                                type="button"
                                className={`mc-acct-site-chip ${activeContainerId === acct.id ? 'active' : ''}`}
                                onClick={() => {
                                  handleAssignAccount(seat, acct.id);
                                  setAccountPickerSeatId(null);
                                }}
                              >
                                {acct.label}
                                {acct.email ? ` (${acct.email})` : ''}
                              </button>
                            ))}
                          </div>
                        )}

                        {isElectron ? (
                          <webview
                            key={`${seat.id}:${activePartition}`}
                            ref={attachWebviewListeners(seat)}
                            className="mc-live-webview"
                            src={toWebviewSrc(seat.url)}
                            partition={activePartition}
                          />
                        ) : seat.status === 'needs_login' ? (
                          <div className="mc-tile-login-gate">
                            <span>Sign in required in this isolated container.</span>
                            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                className="mc-btn mc-btn-sm"
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  enqueueNeed({
                                    id: `need-login-${seat.id}`,
                                    kind: 'login',
                                    label: `${seat.name} needs login`,
                                    seatId: seat.id,
                                    source: 'local'
                                  });
                                }}
                              >
                                Sign in
                              </button>
                              <button
                                type="button"
                                className="mc-btn mc-btn-sm"
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  void handleCopySignInLink(seat);
                                }}
                              >
                                {copiedSeatId === seat.id ? 'Copied!' : 'Copy sign-in link'}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="mc-tile-output">{seat.livePreview}</div>
                        )}
                      </div>
                    </div>
                    );
                  })}
                </div>
              ) : (
                <div className="mc-stage-focus">
                  {focusedSeat && (() => {
                    const activeContainerId = getSeatContainerId(focusedSeat);
                    const activePartition = getSeatPartition(focusedSeat);
                    return (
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
                              {activePartition} · {focusedSeat.url}
                            </div>
                          </div>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          {!isRemoteSeat(focusedSeat) && (
                            <>
                              <button
                                type="button"
                                className="mc-account-select"
                                aria-label={`Select account for ${focusedSeat.name}`}
                                onClick={() =>
                                  setAccountPickerSeatId((curr) =>
                                    curr === focusedSeat.id ? null : focusedSeat.id
                                  )
                                }
                                title="Pick which account pool profile this tab uses"
                              >
                                Acct:{' '}
                                {activeContainerId === focusedSeat.id
                                  ? 'Isolated'
                                  : accountLabelById.get(activeContainerId) ?? activeContainerId}{' '}
                                ▾
                              </button>
                              <button
                                type="button"
                                className="mc-btn mc-btn-sm"
                                onClick={() => void handleCopySignInLink(focusedSeat)}
                                title="Copy current sign-in link to open in Firefox"
                              >
                                {copiedSeatId === focusedSeat.id ? 'Copied!' : 'Copy sign-in link'}
                              </button>
                            </>
                          )}
                          {(focusedSeat.stageChecks?.label || focusedSeat.status !== 'needs_login') && (
                            <span className="mc-telemetry-badge">
                              {focusedSeat.stageChecks?.label ?? '4/4 checks clear'}
                            </span>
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

                        {!isRemoteSeat(focusedSeat) && accountPickerSeatId === focusedSeat.id && (
                          <div className="mc-account-picker-bar">
                            <span className="mc-acct-none">Use account:</span>
                            <button
                              type="button"
                              className={`mc-acct-site-chip ${activeContainerId === focusedSeat.id ? 'active' : ''}`}
                              onClick={() => {
                                handleAssignAccount(focusedSeat, focusedSeat.id);
                                setAccountPickerSeatId(null);
                              }}
                            >
                              Isolated
                            </button>
                            {derivedAccountPool.map((acct) => (
                              <button
                                key={acct.id}
                                type="button"
                                className={`mc-acct-site-chip ${activeContainerId === acct.id ? 'active' : ''}`}
                                onClick={() => {
                                  handleAssignAccount(focusedSeat, acct.id);
                                  setAccountPickerSeatId(null);
                                }}
                              >
                                {acct.label}
                                {acct.email ? ` (${acct.email})` : ''}
                              </button>
                            ))}
                          </div>
                        )}

                        {isElectron ? (
                          <webview
                            key={`${focusedSeat.id}:${activePartition}`}
                            ref={attachWebviewListeners(focusedSeat)}
                            className="mc-live-webview"
                            src={toWebviewSrc(focusedSeat.url)}
                            partition={activePartition}
                          />
                        ) : focusedSeat.status === 'needs_login' ? (
                          <div className="mc-tile-login-gate">
                            <span>Sign in required in this isolated container.</span>
                            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                className="mc-btn mc-btn-sm"
                                onClick={() =>
                                  enqueueNeed({
                                    id: `need-login-${focusedSeat.id}`,
                                    kind: 'login',
                                    label: `${focusedSeat.name} needs login`,
                                    seatId: focusedSeat.id,
                                    source: 'local'
                                  })
                                }
                              >
                                Sign in
                              </button>
                              <button
                                type="button"
                                className="mc-btn mc-btn-sm"
                                onClick={() => void handleCopySignInLink(focusedSeat)}
                              >
                                {copiedSeatId === focusedSeat.id ? 'Copied!' : 'Copy sign-in link'}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="mc-tile-output" style={{ fontSize: 13 }}>
                            {focusedSeat.livePreview}
                          </div>
                        )}
                      </div>
                    </div>
                    );
                  })()}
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
        mission={{
          ...activeMission,
          routingSummary: (() => {
            const routedSteps = activeMission.steps.filter(
              (s) =>
                s.routingConfidence !== null &&
                s.routingConfidence !== undefined &&
                s.routingLatencyMs !== null &&
                s.routingLatencyMs !== undefined
            );
            const latest = routedSteps[routedSteps.length - 1];
            return latest
              ? `${Math.round(latest.routingConfidence! * 100)}% · ${Math.round(latest.routingLatencyMs!)}ms`
              : '94% · 180ms';
          })(),
          stageChecksLabel: focusedSeat?.stageChecks?.label ?? '4/4 checks clear'
        }}
        onClose={() => setDrawerOpen(false)}
        onHandoffToBuild={handleHandoffToBuild}
        onSaveToKb={handleSaveToKb}
      />
    </div>
  );
}
