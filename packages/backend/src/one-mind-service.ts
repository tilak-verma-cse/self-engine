import { randomUUID } from 'node:crypto';
import {
  getWorkflowPack,
  SeatProviderSchema,
  SeatSourceSchema,
  SeatStatusSchema,
  type BrainDoc,
  type DashboardEventMsg,
  type DiscoveryMission,
  type NeedsYouItemRecord,
  type NeedsYouKind,
  type NeedsYouStatus,
  type OneMindMission,
  type OneMindMissionKind,
  type OneMindSeat,
  type SeatProvider,
  type SeatRoutingDecision,
  type SeatSource,
  type SeatStatus,
  type StageCheckState,
  type TaskRecord,
  type ToolSafetyDecision,
  type ToolTier
} from '@self-engine/protocol';
import type { DecisionsReflexAdapter } from './decisions-adapter.js';
import type { DiscoveryEngine } from './discovery.js';
import type { OneMindStore } from './one-mind-store.js';
import type { ScopedApprovalRequest, ScopedToolBridge } from './tool-bridge.js';
import type { SwarmBackend } from './types.js';

export interface OneMindServiceOptions {
  backend: SwarmBackend;
  store: OneMindStore;
  discovery: DiscoveryEngine;
  decisions: DecisionsReflexAdapter;
  toolBridge: ScopedToolBridge;
  repoRoot?: string | null;
  ensureDepartment?: (deptName: string) => Promise<void>;
  onDashboardEvent?: (msg: DashboardEventMsg) => void;
  onScheduleDispatch?: () => void;
}

export interface CreateSeatInput {
  id?: string;
  provider: SeatProvider;
  name?: string;
  url?: string;
  capabilities?: string[];
  source?: SeatSource;
  status?: SeatStatus;
  tierRank?: number;
  containerId?: string | null;
  workerId?: string | null;
}

export interface UpdateSeatInput {
  name?: string;
  status?: SeatStatus;
  capabilities?: string[];
  cooldownSec?: number;
  livePreview?: string;
  stagedOverlay?: string;
  containerId?: string | null;
  pageSnapshot?: {
    url?: string;
    title?: string;
    bodyText?: string;
    htmlSnippet?: string;
  };
}

export interface CheckSeatStageInput {
  url?: string;
  title?: string;
  bodyText?: string;
  htmlSnippet?: string;
}

export interface RouteSeatRequestInput {
  stepLabel: string;
  requiredCapability: string;
  role: string;
  goal?: string;
  pinnedSeatId?: string | null;
}

export interface EnqueueNeedInput {
  id?: string;
  kind: NeedsYouKind;
  label: string;
  code?: string | null;
  seatId?: string | null;
  missionId?: string | null;
  stepId?: string | null;
  taskId?: string | null;
  approvalId?: string | null;
  toolName?: string | null;
  toolTier?: ToolTier | null;
  toolArgs?: Record<string, unknown> | null;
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

const PROVIDER_TIER_RANK: Record<SeatProvider, number> = {
  Claude: 90,
  Gemini: 85,
  ChatGPT: 85,
  Grok: 82,
  Perplexity: 80,
  NotebookLM: 78
};

function makeClearStageChecks(nowIso: string): StageCheckState {
  return {
    loginClear: true,
    captchaClear: true,
    botCheckClear: true,
    readyClear: true,
    passedCount: 4,
    totalCount: 4,
    label: '4/4 checks clear',
    reason: null,
    message: null,
    checkedAt: nowIso
  };
}

function makeBlockedStageChecks(
  nowIso: string,
  reason: 'login_required' | 'captcha_detected' | 'bot_check_detected' | 'manual_review',
  message: string
): StageCheckState {
  const loginClear = reason !== 'login_required';
  const captchaClear = reason !== 'captcha_detected';
  const botCheckClear = reason !== 'bot_check_detected';
  const passedCount = [loginClear, captchaClear, botCheckClear, false].filter(Boolean).length;
  return {
    loginClear,
    captchaClear,
    botCheckClear,
    readyClear: false,
    passedCount,
    totalCount: 4,
    label: `${passedCount}/4 checks clear`,
    reason,
    message,
    checkedAt: nowIso
  };
}

function buildStepDefinitions(kind: OneMindMissionKind) {
  if (kind === 'build') {
    return [
      { label: 'Architecture', requiredCapability: 'Specs', role: 'Architect' },
      { label: 'Implement UI', requiredCapability: 'Best for Code', role: 'Builder' },
      { label: 'Wire Bridge', requiredCapability: 'Best for Code', role: 'Engineer' },
      { label: 'Verify & Test', requiredCapability: 'Reasoning', role: 'QA Skeptic' }
    ];
  }
  return [
    { label: 'Explore', requiredCapability: 'Deep Research', role: 'Researcher' },
    { label: 'Cross-check', requiredCapability: 'Live Citations', role: 'Fact-Checker' },
    { label: 'Build spec', requiredCapability: 'Best for Code', role: 'Architect' },
    { label: 'Critique', requiredCapability: 'Reasoning', role: 'Skeptic' }
  ];
}

export class OneMindService {
  private readonly backend: SwarmBackend;
  private readonly store: OneMindStore;
  private readonly discovery: DiscoveryEngine;
  private readonly decisions: DecisionsReflexAdapter;
  private readonly toolBridge: ScopedToolBridge;
  private readonly repoRoot: string | null;
  private readonly ensureDepartment?: (deptName: string) => Promise<void>;
  private readonly onDashboardEvent?: (msg: DashboardEventMsg) => void;
  private readonly onScheduleDispatch?: () => void;

  private readonly seedLocks = new Map<string, Promise<void>>();
  private readonly missionLocks = new Map<string, Promise<unknown>>();
  private readonly needsYouLocks = new Map<string, Promise<unknown>>();

  constructor(opts: OneMindServiceOptions) {
    this.backend = opts.backend;
    this.store = opts.store;
    this.discovery = opts.discovery;
    this.decisions = opts.decisions;
    this.toolBridge = opts.toolBridge;
    this.repoRoot = opts.repoRoot ?? null;
    this.ensureDepartment = opts.ensureDepartment;
    this.onDashboardEvent = opts.onDashboardEvent;
    this.onScheduleDispatch = opts.onScheduleDispatch;
  }

  private emit(msg: DashboardEventMsg): void {
    this.onDashboardEvent?.(msg);
  }

  private async resolveProjectId(projectId?: string): Promise<string> {
    if (projectId) return projectId;
    const project = await this.backend.getProject();
    return project.id;
  }

  private async withMissionLock<T>(missionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.missionLocks.get(missionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.missionLocks.set(missionId, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.missionLocks.get(missionId) === tail) {
        this.missionLocks.delete(missionId);
      }
    }
  }

  private async withNeedsYouLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.needsYouLocks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.needsYouLocks.set(id, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.needsYouLocks.get(id) === tail) {
        this.needsYouLocks.delete(id);
      }
    }
  }

  async ensureSeeded(projectId?: string): Promise<string> {
    const pid = await this.resolveProjectId(projectId);
    if (this.store.getMeta(pid, 'seeded') === '1') {
      return pid;
    }

    const existingLock = this.seedLocks.get(pid);
    if (existingLock) {
      await existingLock;
      return pid;
    }

    const promise = (async () => {
      if (this.store.getMeta(pid, 'seeded') === '1') return;

      const nowIso = new Date().toISOString();

      // Create linked DiscoveryMission for run-1 so handoff/save-kb work immediately
      let linkedDisc = this.discovery
        .listMissions()
        .find((m) => m.title === 'Multi-container Web AI orchestration');
      if (!linkedDisc) {
        linkedDisc = this.discovery.createDiscoveryMission({
          title: 'Multi-container Web AI orchestration',
          prompt: 'Research multi-container Web AI orchestration and build a prototype spec',
          hypotheses: [
            'Electron persist:container-<id> partitions isolate sessions with ~1/4 RAM overhead',
            'Just-in-time seat routing prevents idle locked accounts across multi-step runs'
          ]
        });
        this.discovery.addEvidence(linkedDisc.id, {
          claim:
            'Electron persist:container-<id> partitions isolate Google/AI cookies per seat at ~1/4 the RAM of browser containers.',
          source: 'Gemini #1 · Released to Pool',
          confidence: 0.94,
          stance: 'supporting',
          verified: true,
          tags: ['electron', 'isolation']
        });
        this.discovery.addEvidence(linkedDisc.id, {
          claim:
            'Dynamic just-in-time seat assignment maximizes utilization and prevents idle locked accounts during multi-step runs.',
          source: 'One Mind Telemetry',
          confidence: 0.96,
          stance: 'supporting',
          verified: true,
          tags: ['routing', 'jit']
        });
        this.discovery.addEvidence(linkedDisc.id, {
          claim:
            'Perplexity free tier rate-limits burst parallel queries after ~12 req/min — One Mind automatically falls back to Gemini or NotebookLM when Perplexity enters cooldown.',
          source: 'Perplexity #1 · Live Check',
          confidence: 0.91,
          stance: 'contradicting',
          verified: true,
          tags: ['rate-limit', 'cooldown']
        });
        this.discovery.advanceStage(linkedDisc.id, 'cross_check');
        linkedDisc = this.discovery.generateReport(linkedDisc.id).mission;
      }

      this.store.withTransaction(() => {
        if (this.store.getMeta(pid, 'seeded') === '1') return;

        const defaultSeats: OneMindSeat[] = [
          {
            id: 'seat-gemini-1',
            projectId: pid,
            name: 'Gemini #1',
            provider: 'Gemini',
            url: PROVIDER_URLS.Gemini,
            capabilities: [...PROVIDER_CAPABILITIES.Gemini],
            source: 'web',
            status: 'ready',
            tierRank: PROVIDER_TIER_RANK.Gemini,
            assignedRole: null,
            assignedStepId: null,
            cooldownUntil: null,
            stagedOverlay: 'In Pool · Waiting for One Mind',
            livePreview:
              'Logged-in Gemini session ready. One Mind will assign a role when needed.',
            stageChecks: makeClearStageChecks(nowIso),
            workerId: null,
            containerId: 'seat-gemini-1',
            createdAt: nowIso,
            updatedAt: nowIso
          },
          {
            id: 'seat-perplexity-1',
            projectId: pid,
            name: 'Perplexity #1',
            provider: 'Perplexity',
            url: PROVIDER_URLS.Perplexity,
            capabilities: [...PROVIDER_CAPABILITIES.Perplexity],
            source: 'web',
            status: 'busy',
            tierRank: PROVIDER_TIER_RANK.Perplexity,
            assignedRole: 'Fact-Checker',
            assignedStepId: 'st-2',
            cooldownUntil: null,
            stagedOverlay: 'Staged as Fact-Checker: cross-check claims & sources',
            livePreview:
              'Cross-checking Electron persist:container-<id> isolation specs and token limits against release notes… 3/4 citations verified.',
            stageChecks: makeClearStageChecks(nowIso),
            workerId: null,
            containerId: 'seat-perplexity-1',
            createdAt: nowIso,
            updatedAt: nowIso
          },
          {
            id: 'seat-notebooklm-1',
            projectId: pid,
            name: 'NotebookLM #1',
            provider: 'NotebookLM',
            url: PROVIDER_URLS.NotebookLM,
            capabilities: [...PROVIDER_CAPABILITIES.NotebookLM],
            source: 'web',
            status: 'ready',
            tierRank: PROVIDER_TIER_RANK.NotebookLM,
            assignedRole: null,
            assignedStepId: null,
            cooldownUntil: null,
            stagedOverlay: 'In Pool · Waiting for One Mind',
            livePreview:
              'Indexed 9 local architecture notes & PDF transcripts. Free in pool for the next assignment.',
            stageChecks: makeClearStageChecks(nowIso),
            workerId: null,
            containerId: 'seat-notebooklm-1',
            createdAt: nowIso,
            updatedAt: nowIso
          },
          {
            id: 'seat-claude-1',
            projectId: pid,
            name: 'Claude #1',
            provider: 'Claude',
            url: PROVIDER_URLS.Claude,
            capabilities: [...PROVIDER_CAPABILITIES.Claude],
            source: 'web',
            status: 'ready',
            tierRank: PROVIDER_TIER_RANK.Claude,
            assignedRole: null,
            assignedStepId: null,
            cooldownUntil: null,
            stagedOverlay: 'In Pool · Waiting for One Mind',
            livePreview:
              'Ready in pool. One Mind will pick Claude automatically for architecture or code.',
            stageChecks: makeClearStageChecks(nowIso),
            workerId: null,
            containerId: 'seat-claude-1',
            createdAt: nowIso,
            updatedAt: nowIso
          },
          {
            id: 'seat-chatgpt-2',
            projectId: pid,
            name: 'ChatGPT #2',
            provider: 'ChatGPT',
            url: PROVIDER_URLS.ChatGPT,
            capabilities: [...PROVIDER_CAPABILITIES.ChatGPT],
            source: 'web',
            status: 'needs_login',
            tierRank: PROVIDER_TIER_RANK.ChatGPT,
            assignedRole: null,
            assignedStepId: null,
            cooldownUntil: null,
            stagedOverlay: 'Session paused · Sign in to join Available Pool',
            livePreview:
              'Sign-in required in this isolated container before One Mind can assign it.',
            stageChecks: makeBlockedStageChecks(
              nowIso,
              'login_required',
              'Sign-in required in this isolated container before One Mind can assign it.'
            ),
            workerId: null,
            containerId: 'seat-chatgpt-2',
            createdAt: nowIso,
            updatedAt: nowIso
          }
        ];

        for (const seat of defaultSeats) {
          if (!this.store.getSeat(seat.id)) {
            this.store.saveSeat(seat);
          }
        }

        if (!this.store.getMission('run-1')) {
          const initialMission: OneMindMission = {
            id: 'run-1',
            projectId: pid,
            goal: 'Research multi-container Web AI orchestration and build a prototype spec',
            kind: 'discovery',
            status: 'active',
            discoveryMissionId: linkedDisc!.id,
            handoffSwarmTaskId: null,
            steps: [
              {
                id: 'st-1',
                missionId: 'run-1',
                orderIndex: 0,
                label: 'Explore',
                requiredCapability: 'Deep Research',
                role: 'Researcher',
                seatId: 'seat-gemini-1',
                seatName: 'Gemini #1',
                pinnedSeatId: null,
                autoRouted: true,
                routingConfidence: 0.94,
                routingLatencyMs: 180,
                routingSource: 'local-fallback',
                status: 'done',
                progress: 100,
                streamedResult:
                  'Isolated Electron partitions keep 5+ logged-in Web AI sessions under 1.1 GB RAM with separate cookies and zero Docker overhead. (Gemini #1 returned to Available Pool.)',
                outputChunks: [
                  'Isolated Electron partitions keep 5+ logged-in Web AI sessions under 1.1 GB RAM with separate cookies and zero Docker overhead. (Gemini #1 returned to Available Pool.)'
                ],
                startedAt: nowIso,
                completedAt: nowIso
              },
              {
                id: 'st-2',
                missionId: 'run-1',
                orderIndex: 1,
                label: 'Cross-check',
                requiredCapability: 'Live Citations',
                role: 'Fact-Checker',
                seatId: 'seat-perplexity-1',
                seatName: 'Perplexity #1',
                pinnedSeatId: null,
                autoRouted: true,
                routingConfidence: 0.94,
                routingLatencyMs: 180,
                routingSource: 'local-fallback',
                status: 'running',
                progress: 72,
                streamedResult:
                  'Verifying rate-limit recovery curves across Gemini, Claude, ChatGPT, and Perplexity web tiers…',
                outputChunks: [
                  'Verifying rate-limit recovery curves across Gemini, Claude, ChatGPT, and Perplexity web tiers…'
                ],
                startedAt: nowIso,
                completedAt: null
              },
              {
                id: 'st-3',
                missionId: 'run-1',
                orderIndex: 2,
                label: 'Build spec',
                requiredCapability: 'Best for Code',
                role: 'Architect',
                seatId: null,
                seatName: null,
                pinnedSeatId: null,
                autoRouted: true,
                routingConfidence: null,
                routingLatencyMs: null,
                routingSource: null,
                status: 'pending',
                progress: 0,
                streamedResult: '',
                outputChunks: [],
                startedAt: null,
                completedAt: null
              },
              {
                id: 'st-4',
                missionId: 'run-1',
                orderIndex: 3,
                label: 'Critique',
                requiredCapability: 'Reasoning',
                role: 'Skeptic',
                seatId: null,
                seatName: null,
                pinnedSeatId: null,
                autoRouted: true,
                routingConfidence: null,
                routingLatencyMs: null,
                routingSource: null,
                status: 'pending',
                progress: 0,
                streamedResult: '',
                outputChunks: [],
                startedAt: null,
                completedAt: null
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
            ],
            rubric: {
              score: 4.8,
              label: 'Rubric 4.8/5',
              rationale:
                '3 verified evidence items across isolated session partitions with cross-checked rate-limit constraints.',
              source: 'local-fallback',
              latencyMs: 12
            },
            savedToKb: false,
            savedBrainKey: null,
            createdAt: nowIso,
            updatedAt: nowIso
          };
          this.store.saveMission(initialMission);
        }

        this.store.setMeta(pid, 'seeded', '1');
      });
    })();

    this.seedLocks.set(pid, promise);
    try {
      await promise;
    } finally {
      this.seedLocks.delete(pid);
    }
    return pid;
  }

  sweepCooldowns(projectId: string): OneMindSeat[] {
    const nowIso = new Date().toISOString();
    const seats = this.store.listSeats(projectId);
    const recovered: OneMindSeat[] = [];

    for (const seat of seats) {
      if (seat.status === 'cooldown' && seat.cooldownUntil && seat.cooldownUntil <= nowIso) {
        const updated: OneMindSeat = {
          ...seat,
          status: 'ready',
          assignedRole: null,
          assignedStepId: null,
          cooldownUntil: null,
          stagedOverlay: 'In Pool · Waiting for One Mind',
          livePreview: 'Cooldown expired. Seat returned to Available Pool.',
          stageChecks: makeClearStageChecks(nowIso),
          updatedAt: nowIso
        };
        this.store.saveSeat(updated);
        recovered.push(updated);
        this.emit({ type: 'onemind:seat_updated', seat: updated });
      }
    }

    return recovered;
  }

  async getState(projectId?: string): Promise<{
    seats: OneMindSeat[];
    missions: OneMindMission[];
    needsYou: NeedsYouItemRecord[];
    decisionsEnabled: boolean;
  }> {
    const pid = await this.ensureSeeded(projectId);
    this.sweepCooldowns(pid);
    return {
      seats: this.store.listSeats(pid),
      missions: this.store.listMissions(pid),
      needsYou: this.store.listNeedsYou(pid, 'pending'),
      decisionsEnabled: this.decisions.isGeminiEnabled
    };
  }

  async listSeats(projectId?: string): Promise<OneMindSeat[]> {
    const pid = await this.ensureSeeded(projectId);
    this.sweepCooldowns(pid);
    return this.store.listSeats(pid);
  }

  async createSeat(input: CreateSeatInput, projectId?: string): Promise<OneMindSeat> {
    const pid = await this.ensureSeeded(projectId);
    const provider = SeatProviderSchema.parse(input.provider);
    const source = input.source ? SeatSourceSchema.parse(input.source) : 'web';
    const status = input.status ? SeatStatusSchema.parse(input.status) : 'ready';
    const existing = this.store.listSeats(pid);
    const sameProviderCount = existing.filter((s) => s.provider === provider).length;
    const nowIso = new Date().toISOString();

    const id = input.id?.trim() || `seat-${provider.toLowerCase()}-${randomUUID().slice(0, 8)}`;
    const name = input.name?.trim() || `${provider} #${sameProviderCount + 1}`;
    const capabilities =
      input.capabilities && input.capabilities.length > 0
        ? [...input.capabilities]
        : [...PROVIDER_CAPABILITIES[provider]];

    const stageChecks =
      status === 'needs_login'
        ? makeBlockedStageChecks(
            nowIso,
            'login_required',
            'Sign-in required in this isolated container before One Mind can assign it.'
          )
        : status === 'cooldown'
          ? makeBlockedStageChecks(nowIso, 'manual_review', 'Seat is in cooldown.')
          : makeClearStageChecks(nowIso);

    const seat: OneMindSeat = {
      id,
      projectId: pid,
      name,
      provider,
      url: input.url?.trim() || PROVIDER_URLS[provider],
      capabilities,
      source,
      status,
      tierRank:
        typeof input.tierRank === 'number' && Number.isFinite(input.tierRank)
          ? input.tierRank
          : PROVIDER_TIER_RANK[provider],
      assignedRole: null,
      assignedStepId: null,
      cooldownUntil: null,
      stagedOverlay:
        status === 'needs_login'
          ? 'Session paused · Sign in to join Available Pool'
          : 'In Pool · Waiting for One Mind',
      livePreview:
        status === 'needs_login'
          ? 'Sign-in required in this isolated container before One Mind can assign it.'
          : `New ${provider} session ready in pool.`,
      stageChecks,
      workerId: input.workerId ?? null,
      containerId: input.containerId !== undefined ? input.containerId : id,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    this.store.saveSeat(seat);
    this.emit({ type: 'onemind:seat_updated', seat });
    return seat;
  }

  async updateSeat(id: string, input: UpdateSeatInput): Promise<OneMindSeat> {
    await this.ensureSeeded();
    const existing = this.store.getSeat(id);
    if (!existing) {
      throw new Error(`Seat not found: ${id}`);
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let nextStatus = input.status ? SeatStatusSchema.parse(input.status) : existing.status;
    let cooldownUntil = existing.cooldownUntil;
    if (typeof input.cooldownSec === 'number' && input.cooldownSec > 0) {
      nextStatus = 'cooldown';
      cooldownUntil = new Date(nowMs + input.cooldownSec * 1000).toISOString();
    } else if (nextStatus === 'ready') {
      cooldownUntil = null;
    }

    let stageChecks = existing.stageChecks;
    if (input.pageSnapshot) {
      const checked = await this.decisions.evaluateScreenState({
        seatId: existing.id,
        provider: existing.provider,
        status: nextStatus,
        ...input.pageSnapshot
      });
      stageChecks = {
        loginClear: checked.loginClear,
        captchaClear: checked.captchaClear,
        botCheckClear: checked.botCheckClear,
        readyClear: checked.readyClear,
        passedCount: checked.passedCount,
        totalCount: 4,
        label: checked.label,
        reason: checked.reason ?? null,
        message: checked.message ?? null,
        checkedAt: checked.checkedAt
      };
      if (!checked.loginClear) {
        nextStatus = 'needs_login';
      }
    } else if (input.status === 'ready') {
      stageChecks = makeClearStageChecks(nowIso);
    } else if (input.status === 'needs_login') {
      stageChecks = makeBlockedStageChecks(
        nowIso,
        'login_required',
        'Sign-in required before One Mind can assign this seat.'
      );
    }

    const updated: OneMindSeat = {
      ...existing,
      name: input.name?.trim() || existing.name,
      status: nextStatus,
      capabilities: input.capabilities ? [...input.capabilities] : existing.capabilities,
      cooldownUntil,
      assignedRole: nextStatus === 'ready' ? null : existing.assignedRole,
      assignedStepId: nextStatus === 'ready' ? null : existing.assignedStepId,
      stagedOverlay:
        input.stagedOverlay ??
        (nextStatus === 'ready' ? 'In Pool · Waiting for One Mind' : existing.stagedOverlay),
      livePreview: input.livePreview ?? existing.livePreview,
      containerId: input.containerId !== undefined ? input.containerId : existing.containerId,
      stageChecks,
      updatedAt: nowIso
    };

    this.store.saveSeat(updated);
    this.emit({ type: 'onemind:seat_updated', seat: updated });
    return updated;
  }

  async deleteSeat(id: string): Promise<{ deleted: true; seatId: string }> {
    await this.ensureSeeded();
    const deleted = this.store.deleteSeat(id);
    if (!deleted) {
      throw new Error(`Seat not found: ${id}`);
    }
    this.emit({ type: 'onemind:seat_removed', seatId: id });
    return { deleted: true, seatId: id };
  }

  async releaseSeat(id: string): Promise<OneMindSeat> {
    await this.ensureSeeded();
    const existing = this.store.getSeat(id);
    if (!existing) {
      throw new Error(`Seat not found: ${id}`);
    }
    const nowIso = new Date().toISOString();
    const updated: OneMindSeat = {
      ...existing,
      status: 'ready',
      assignedRole: null,
      assignedStepId: null,
      cooldownUntil: null,
      stagedOverlay: 'In Pool · Waiting for One Mind',
      livePreview: 'Released back to Available Pool and ready for the next task.',
      stageChecks: makeClearStageChecks(nowIso),
      updatedAt: nowIso
    };
    this.store.saveSeat(updated);
    this.emit({ type: 'onemind:seat_updated', seat: updated });
    return updated;
  }

  async cooldownSeat(
    id: string,
    cooldownSec = 60,
    reason?: string
  ): Promise<OneMindSeat> {
    await this.ensureSeeded();
    const existing = this.store.getSeat(id);
    if (!existing) {
      throw new Error(`Seat not found: ${id}`);
    }
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const sec = Number.isFinite(cooldownSec) && cooldownSec > 0 ? cooldownSec : 60;
    const cooldownUntil = new Date(nowMs + sec * 1000).toISOString();

    const updated: OneMindSeat = {
      ...existing,
      status: 'cooldown',
      assignedRole: null,
      assignedStepId: null,
      cooldownUntil,
      stagedOverlay: reason ? `Cooldown · ${reason}` : 'Cooldown · Rate limit recovery',
      livePreview: reason
        ? `Seat placed in cooldown (${sec}s): ${reason}`
        : `Seat placed in cooldown for ${sec}s.`,
      stageChecks: makeBlockedStageChecks(
        nowIso,
        'manual_review',
        reason ?? `Seat in cooldown until ${cooldownUntil}`
      ),
      updatedAt: nowIso
    };

    this.store.saveSeat(updated);
    this.emit({ type: 'onemind:seat_updated', seat: updated });
    return updated;
  }

  async checkSeatStage(
    id: string,
    snapshot: CheckSeatStageInput = {}
  ): Promise<{
    seat: OneMindSeat;
    stageChecks: StageCheckState;
    needsYouItem?: NeedsYouItemRecord;
  }> {
    await this.ensureSeeded();
    const existing = this.store.getSeat(id);
    if (!existing) {
      throw new Error(`Seat not found: ${id}`);
    }

    const evalResult = await this.decisions.evaluateScreenState({
      seatId: existing.id,
      provider: existing.provider,
      status: existing.status,
      url: snapshot.url ?? existing.url,
      title: snapshot.title,
      bodyText: snapshot.bodyText,
      htmlSnippet: snapshot.htmlSnippet
    });

    const stageChecks: StageCheckState = {
      loginClear: evalResult.loginClear,
      captchaClear: evalResult.captchaClear,
      botCheckClear: evalResult.botCheckClear,
      readyClear: evalResult.readyClear,
      passedCount: evalResult.passedCount,
      totalCount: 4,
      label: evalResult.label,
      reason: evalResult.reason ?? null,
      message: evalResult.message ?? null,
      checkedAt: evalResult.checkedAt
    };

    const nowIso = new Date().toISOString();
    let nextStatus = existing.status;
    let nextOverlay = existing.stagedOverlay;
    let nextPreview = existing.livePreview;
    let needsYouItem: NeedsYouItemRecord | undefined;

    if (!stageChecks.readyClear) {
      if (!stageChecks.loginClear) {
        nextStatus = 'needs_login';
        nextOverlay = 'Session paused · Sign in to join Available Pool';
        nextPreview =
          stageChecks.message ??
          'Sign-in required in this isolated container before One Mind can assign it.';
      } else if (!stageChecks.captchaClear || !stageChecks.botCheckClear) {
        nextOverlay = 'Session paused · Verification check required';
        nextPreview = stageChecks.message ?? 'Bot or CAPTCHA verification detected.';
      }

      if (!stageChecks.loginClear || !stageChecks.captchaClear || !stageChecks.botCheckClear) {
        const needKind: NeedsYouKind = !stageChecks.loginClear ? 'login' : 'bot_check';
        const existingPending = this.store
          .listNeedsYou(existing.projectId, 'pending')
          .find((n) => n.seatId === existing.id && n.kind === needKind);

        if (!existingPending) {
          needsYouItem = {
            id: `need-${needKind}-${existing.id}-${randomUUID().slice(0, 6)}`,
            projectId: existing.projectId,
            kind: needKind,
            status: 'pending',
            label:
              needKind === 'login'
                ? `${existing.name} needs login`
                : `${existing.name} needs verification`,
            code: stageChecks.reason ?? null,
            seatId: existing.id,
            missionId: null,
            stepId: existing.assignedStepId,
            taskId: null,
            approvalId: null,
            toolName: null,
            toolTier: null,
            toolArgs: null,
            safetyDecision: null,
            decisionNote: null,
            createdAt: nowIso,
            resolvedAt: null
          };
          this.store.saveNeedsYou(needsYouItem);
          this.emit({ type: 'onemind:needs_you_updated', item: needsYouItem });
        } else {
          needsYouItem = existingPending;
        }
      }
    } else if (existing.status === 'needs_login') {
      nextStatus = 'ready';
      nextOverlay = 'In Pool · Waiting for One Mind';
      nextPreview = 'Session verified and ready in Available Pool.';
    }

    const updated: OneMindSeat = {
      ...existing,
      status: nextStatus,
      stagedOverlay: nextOverlay,
      livePreview: nextPreview,
      stageChecks,
      updatedAt: nowIso
    };

    this.store.saveSeat(updated);
    this.emit({ type: 'onemind:seat_updated', seat: updated });

    return {
      seat: updated,
      stageChecks,
      ...(needsYouItem ? { needsYouItem } : {})
    };
  }

  async routeSeat(
    input: RouteSeatRequestInput,
    projectId?: string
  ): Promise<SeatRoutingDecision> {
    const pid = await this.ensureSeeded(projectId);
    this.sweepCooldowns(pid);
    const candidates = this.store.listSeats(pid);
    return this.decisions.routeSeat({
      ...input,
      candidates
    });
  }

  async listMissions(projectId?: string): Promise<OneMindMission[]> {
    const pid = await this.ensureSeeded(projectId);
    return this.store.listMissions(pid);
  }

  async getMission(id: string): Promise<OneMindMission | null> {
    await this.ensureSeeded();
    return this.store.getMission(id);
  }

  async createMission(
    input: { goal: string; kind?: OneMindMissionKind },
    projectId?: string
  ): Promise<{
    mission: OneMindMission;
    seats: OneMindSeat[];
    needsYou: NeedsYouItemRecord[];
  }> {
    const goal = input.goal?.trim();
    if (!goal) {
      throw new Error('Mission goal is required');
    }

    const pid = await this.ensureSeeded(projectId);
    this.sweepCooldowns(pid);

    const effectiveKind: OneMindMissionKind =
      input.kind ?? (/\b(build|prototype|test)\b/i.test(goal) ? 'build' : 'discovery');

    const nowIso = new Date().toISOString();
    const missionId = `run-${randomUUID().slice(0, 8)}`;
    const stepDefs = buildStepDefinitions(effectiveKind);

    // Release any currently busy seats before routing Step 1
    const currentSeats = this.store.listSeats(pid);
    const releasedSeats: OneMindSeat[] = [];
    const resetPool = currentSeats.map((seat) => {
      if (seat.status === 'busy') {
        const released: OneMindSeat = {
          ...seat,
          status: 'ready',
          assignedRole: null,
          assignedStepId: null,
          stagedOverlay: 'In Pool · Waiting for One Mind',
          livePreview: 'Released back to Available Pool for new mission.',
          updatedAt: nowIso
        };
        releasedSeats.push(released);
        return released;
      }
      return seat;
    });

    const firstDef = stepDefs[0];
    const firstStepId = `step-${missionId}-0`;
    const routing = await this.decisions.routeSeat({
      stepLabel: firstDef.label,
      requiredCapability: firstDef.requiredCapability,
      role: firstDef.role,
      goal,
      candidates: resetPool
    });

    const pickedSeat = routing.seatId
      ? resetPool.find((s) => s.id === routing.seatId) ?? null
      : null;

    let discoveryMissionId: string | null = null;
    if (effectiveKind === 'discovery') {
      const disc = this.discovery.createDiscoveryMission({
        title: goal.slice(0, 100),
        prompt: goal
      });
      if (pickedSeat) {
        this.discovery.addEvidence(disc.id, {
          claim: `Initial synthesis dispatched to ${pickedSeat.name} (${routing.rationale}).`,
          source: 'One Mind Router',
          confidence: routing.confidence,
          stance: 'supporting',
          verified: true,
          tags: ['routing']
        });
      }
      discoveryMissionId = disc.id;
    }

    const initialEvidence = [
      {
        id: `ev-${missionId}-1`,
        claim: `Initial synthesis dispatched to ${pickedSeat?.name ?? 'pending pool seat'} based on "${firstDef.requiredCapability}" capability match.`,
        source: 'One Mind Router',
        confidence: pickedSeat ? routing.confidence : 0.78
      }
    ];
    const initialSummary = `One Mind planned ${stepDefs.length} dynamic steps for "${goal}", assigning the best available pool seat just-in-time for each step and releasing it immediately upon completion.`;
    const initialContradictions = [
      'Remaining steps stay unassigned until execution so faster or freshly cooled-down seats can be chosen dynamically.'
    ];

    const initialRubric = await this.decisions.scoreEvidenceRubric({
      goal,
      summary: initialSummary,
      evidence: initialEvidence,
      contradictions: initialContradictions
    });

    const steps = stepDefs.map((def, idx) => {
      const isFirst = idx === 0;
      const assigned = isFirst && pickedSeat;
      return {
        id: `step-${missionId}-${idx}`,
        missionId,
        orderIndex: idx,
        label: def.label,
        requiredCapability: def.requiredCapability,
        role: def.role,
        seatId: assigned ? pickedSeat.id : null,
        seatName: assigned ? pickedSeat.name : null,
        pinnedSeatId: null,
        autoRouted: true,
        routingConfidence: isFirst ? routing.confidence : null,
        routingLatencyMs: isFirst ? routing.latencyMs : null,
        routingSource: isFirst ? routing.source : null,
        status: isFirst ? ('running' as const) : ('pending' as const),
        progress: isFirst ? (pickedSeat ? 48 : 25) : 0,
        streamedResult: isFirst
          ? pickedSeat
            ? `One Mind picked ${pickedSeat.name} from Available Pool as "${def.role}" for "${goal}"…`
            : `Waiting for a ready seat in Available Pool (${def.requiredCapability})…`
          : '',
        outputChunks: isFirst
          ? [
              pickedSeat
                ? `One Mind picked ${pickedSeat.name} from Available Pool as "${def.role}" for "${goal}"…`
                : `Waiting for a ready seat in Available Pool (${def.requiredCapability})…`
            ]
          : [],
        startedAt: isFirst ? nowIso : null,
        completedAt: null
      };
    });

    const mission: OneMindMission = {
      id: missionId,
      projectId: pid,
      goal,
      kind: effectiveKind,
      status: 'active',
      discoveryMissionId,
      handoffSwarmTaskId: null,
      steps,
      summary: initialSummary,
      evidence: initialEvidence,
      contradictions: initialContradictions,
      rubric: initialRubric,
      savedToKb: false,
      savedBrainKey: null,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    let buildToolNeed: NeedsYouItemRecord | null = null;
    if (effectiveKind === 'build') {
      const toolArgs = {
        command: 'npm test',
        cwd: this.repoRoot ?? this.toolBridge.getAllowedRoots()[0]
      };
      const invokeRes = await this.toolBridge.invoke(
        'run_command',
        toolArgs,
        `Verify build mission: ${goal}`
      );
      if (invokeRes.status === 'pending_approval' && invokeRes.approval) {
        const safetyDecision = await this.decisions.checkToolSafety({
          tool: 'run_command',
          tier: 'exec',
          args: toolArgs,
          reason: `Verify build mission: ${goal}`
        });
        buildToolNeed = {
          id: `need-tool-${invokeRes.approval.id}`,
          projectId: pid,
          kind: 'tool',
          status: 'pending',
          label: 'Run in ~/Documents/Self Engine?',
          code: 'npm test',
          seatId: null,
          missionId,
          stepId: null,
          taskId: null,
          approvalId: invokeRes.approval.id,
          toolName: 'run_command',
          toolTier: 'exec',
          toolArgs,
          safetyDecision,
          decisionNote: null,
          createdAt: nowIso,
          resolvedAt: null
        };
      }
    }

    const updatedPickedSeat: OneMindSeat | null = pickedSeat
      ? {
          ...pickedSeat,
          status: 'busy',
          assignedRole: firstDef.role,
          assignedStepId: firstStepId,
          stagedOverlay: `Staged as ${firstDef.role}: ${firstDef.label} — ${goal.slice(0, 38)}`,
          livePreview: `One Mind picked this seat from the pool for "${goal}".`,
          updatedAt: nowIso
        }
      : null;

    this.store.withTransaction(() => {
      for (const rel of releasedSeats) {
        if (!updatedPickedSeat || rel.id !== updatedPickedSeat.id) {
          this.store.saveSeat(rel);
        }
      }

      if (updatedPickedSeat) {
        this.store.saveSeat(updatedPickedSeat);
      }

      this.store.saveMission(mission);
      if (buildToolNeed) {
        this.store.saveNeedsYou(buildToolNeed);
      }
    });

    for (const rel of releasedSeats) {
      if (!updatedPickedSeat || rel.id !== updatedPickedSeat.id) {
        this.emit({ type: 'onemind:seat_updated', seat: rel });
      }
    }
    if (updatedPickedSeat) {
      this.emit({ type: 'onemind:seat_updated', seat: updatedPickedSeat });
    }
    this.emit({ type: 'onemind:mission_updated', mission });
    if (buildToolNeed) {
      this.emit({ type: 'onemind:needs_you_updated', item: buildToolNeed });
    }

    return {
      mission,
      seats: this.store.listSeats(pid),
      needsYou: this.store.listNeedsYou(pid, 'pending')
    };
  }

  async advanceMission(id: string): Promise<{
    mission: OneMindMission;
    seats: OneMindSeat[];
    needsYou: NeedsYouItemRecord[];
  }> {
    return this.withMissionLock(id, async () => {
      const pid = await this.ensureSeeded();
      this.sweepCooldowns(pid);

      const currentMission = this.store.getMission(id);
      if (!currentMission) {
        throw new Error(`Mission not found: ${id}`);
      }

      const nowIso = new Date().toISOString();
      const nextSteps = currentMission.steps.map((s) => ({
        ...s,
        outputChunks: [...s.outputChunks]
      }));
      const runningIdx = nextSteps.findIndex((s) => s.status === 'running');
      const pendingIdx = nextSteps.findIndex((s) => s.status === 'pending');

      if (runningIdx !== -1) {
        const runningStep = nextSteps[runningIdx];
        const runningSeat = runningStep.seatId ? this.store.getSeat(runningStep.seatId) : null;
        const pinnedSeatForRunning = runningStep.pinnedSeatId
          ? this.store.getSeat(runningStep.pinnedSeatId)
          : null;
        const pendingNeeds = this.store.listNeedsYou(currentMission.projectId, 'pending');

        const seatBlocked = Boolean(
          runningSeat &&
            (runningSeat.status === 'needs_login' || !runningSeat.stageChecks.readyClear)
        );
        const pinnedSeatBlocked = Boolean(
          pinnedSeatForRunning &&
            (pinnedSeatForRunning.status === 'needs_login' ||
              !pinnedSeatForRunning.stageChecks.readyClear)
        );
        const stepHasPendingBlocker = pendingNeeds.some(
          (n) =>
            (n.kind === 'tool' && n.stepId === runningStep.id) ||
            ((n.kind === 'login' || n.kind === 'bot_check') &&
              ((runningStep.seatId !== null && n.seatId === runningStep.seatId) ||
                (runningStep.pinnedSeatId !== null && n.seatId === runningStep.pinnedSeatId) ||
                (n.seatId === null && n.stepId === runningStep.id)))
        );

        if (seatBlocked || pinnedSeatBlocked || stepHasPendingBlocker) {
          const blockedSeat =
            runningSeat &&
            (runningSeat.status === 'needs_login' || !runningSeat.stageChecks.readyClear)
              ? runningSeat
              : pinnedSeatForRunning &&
                  (pinnedSeatForRunning.status === 'needs_login' ||
                    !pinnedSeatForRunning.stageChecks.readyClear)
                ? pinnedSeatForRunning
                : null;

          let createdBlockedNeed: NeedsYouItemRecord | null = null;
          if (blockedSeat) {
            const needKind: NeedsYouKind =
              blockedSeat.status === 'needs_login' || !blockedSeat.stageChecks.loginClear
                ? 'login'
                : 'bot_check';
            const existingSeatNeed = pendingNeeds.find(
              (n) => n.seatId === blockedSeat.id && (n.kind === 'login' || n.kind === 'bot_check')
            );
            if (!existingSeatNeed) {
              createdBlockedNeed = {
                id: `need-${needKind}-${blockedSeat.id}-${randomUUID().slice(0, 6)}`,
                projectId: currentMission.projectId,
                kind: needKind,
                status: 'pending',
                label:
                  needKind === 'login'
                    ? `${blockedSeat.name} needs login`
                    : `${blockedSeat.name} needs verification`,
                code: blockedSeat.stageChecks.reason ?? 'login_required',
                seatId: blockedSeat.id,
                missionId: currentMission.id,
                stepId: runningStep.id,
                taskId: null,
                approvalId: null,
                toolName: null,
                toolTier: null,
                toolArgs: null,
                safetyDecision: null,
                decisionNote: null,
                createdAt: nowIso,
                resolvedAt: null
              };
              this.store.saveNeedsYou(createdBlockedNeed);
              this.emit({ type: 'onemind:needs_you_updated', item: createdBlockedNeed });
            }
          }

          const pausedProgress = Math.min(runningStep.progress || 25, 25);
          const pausedMsg = blockedSeat
            ? `Paused on ${blockedSeat.name} — awaiting 1-click resolution in Floating Action Pill.`
            : runningStep.streamedResult ||
              `Paused on ${runningStep.label} — awaiting pending approval in Floating Action Pill.`;
          let returnedMission = currentMission;
          if (runningStep.progress !== pausedProgress || runningStep.streamedResult !== pausedMsg) {
            nextSteps[runningIdx] = {
              ...runningStep,
              progress: pausedProgress,
              streamedResult: pausedMsg
            };
            returnedMission = {
              ...currentMission,
              steps: nextSteps,
              updatedAt: nowIso
            };
            this.store.saveMission(returnedMission);
            this.emit({ type: 'onemind:mission_updated', mission: returnedMission });
          }

          return {
            mission: returnedMission,
            seats: this.store.listSeats(currentMission.projectId),
            needsYou: this.store.listNeedsYou(currentMission.projectId, 'pending')
          };
        }
      }

      const currentSeats = this.store.listSeats(currentMission.projectId);
      const releasedSeatId =
        runningIdx !== -1 ? nextSteps[runningIdx].seatId : null;

      // Pre-evaluate routing / rubric / tool-check before entering synchronous SQLite transaction
      const candidatePool = currentSeats.map((s) =>
        releasedSeatId && s.id === releasedSeatId
          ? {
              ...s,
              status: 'ready' as const,
              assignedRole: null,
              assignedStepId: null
            }
          : s
      );

      let routingDecision: SeatRoutingDecision | null = null;
      let queuedNeed: NeedsYouItemRecord | null = null;
      let pausedOnPinnedLogin = false;

      if (pendingIdx !== -1) {
        const nextStep = nextSteps[pendingIdx];
        const pinnedSeat = nextStep.pinnedSeatId
          ? candidatePool.find((s) => s.id === nextStep.pinnedSeatId) ?? null
          : null;

        if (pinnedSeat && pinnedSeat.status === 'needs_login') {
          pausedOnPinnedLogin = true;
          const existingPending = this.store
            .listNeedsYou(currentMission.projectId, 'pending')
            .find((n) => n.seatId === pinnedSeat.id && n.kind === 'login');
          if (!existingPending) {
            queuedNeed = {
              id: `need-login-${pinnedSeat.id}-${randomUUID().slice(0, 6)}`,
              projectId: currentMission.projectId,
              kind: 'login',
              status: 'pending',
              label: `${pinnedSeat.name} needs login`,
              code: 'login_required',
              seatId: pinnedSeat.id,
              missionId: currentMission.id,
              stepId: nextStep.id,
              taskId: null,
              approvalId: null,
              toolName: null,
              toolTier: null,
              toolArgs: null,
              safetyDecision: null,
              decisionNote: null,
              createdAt: nowIso,
              resolvedAt: null
            };
          }
        } else {
          const loginCapMatch = candidatePool.find(
            (s) =>
              s.status === 'needs_login' &&
              s.capabilities.some(
                (cap) => cap.toLowerCase() === nextStep.requiredCapability.toLowerCase()
              )
          );

          if (loginCapMatch) {
            const existingPending = this.store
              .listNeedsYou(currentMission.projectId, 'pending')
              .find((n) => n.seatId === loginCapMatch.id && n.kind === 'login');
            if (!existingPending) {
              queuedNeed = {
                id: `need-login-${loginCapMatch.id}-${randomUUID().slice(0, 6)}`,
                projectId: currentMission.projectId,
                kind: 'login',
                status: 'pending',
                label: `${loginCapMatch.name} needs login`,
                code: 'login_required',
                seatId: loginCapMatch.id,
                missionId: currentMission.id,
                stepId: nextStep.id,
                taskId: null,
                approvalId: null,
                toolName: null,
                toolTier: null,
                toolArgs: null,
                safetyDecision: null,
                decisionNote: null,
                createdAt: nowIso,
                resolvedAt: null
              };
            }
          } else if (
            currentMission.kind === 'build' &&
            nextStep.label === 'Verify & Test'
          ) {
            const existingToolPending = this.store
              .listNeedsYou(currentMission.projectId, 'pending')
              .find((n) => n.missionId === currentMission.id && n.kind === 'tool');
            if (!existingToolPending) {
              const toolArgs = {
                command: 'npm test',
                cwd: this.repoRoot ?? this.toolBridge.getAllowedRoots()[0]
              };
              const invokeRes = await this.toolBridge.invoke(
                'run_command',
                toolArgs,
                `Verify step "${nextStep.label}" for mission ${currentMission.id}`
              );
              if (invokeRes.status === 'pending_approval' && invokeRes.approval) {
                const safetyDecision = await this.decisions.checkToolSafety({
                  tool: 'run_command',
                  tier: 'exec',
                  args: toolArgs,
                  reason: `Verify step "${nextStep.label}"`
                });
                queuedNeed = {
                  id: `need-tool-${invokeRes.approval.id}`,
                  projectId: currentMission.projectId,
                  kind: 'tool',
                  status: 'pending',
                  label: 'Run in ~/Documents/Self Engine?',
                  code: 'npm test',
                  seatId: null,
                  missionId: currentMission.id,
                  stepId: nextStep.id,
                  taskId: null,
                  approvalId: invokeRes.approval.id,
                  toolName: 'run_command',
                  toolTier: 'exec',
                  toolArgs,
                  safetyDecision,
                  decisionNote: null,
                  createdAt: nowIso,
                  resolvedAt: null
                };
              }
            }
          }

          routingDecision = await this.decisions.routeSeat({
            stepLabel: nextStep.label,
            requiredCapability: nextStep.requiredCapability,
            role: nextStep.role,
            goal: currentMission.goal,
            pinnedSeatId: nextStep.pinnedSeatId,
            candidates: candidatePool
          });
        }
      }

      // Update DiscoveryEngine before committing SQLite transaction
      const updatedEvidence = [...currentMission.evidence];
      let updatedSummary = currentMission.summary;
      let updatedContradictions = [...currentMission.contradictions];

      if (runningIdx !== -1) {
        const doneStep = nextSteps[runningIdx];
        const completionText = doneStep.seatName
          ? `Completed ${doneStep.label} via ${doneStep.seatName} (${doneStep.role}). Released back to Available Pool.`
          : `Completed ${doneStep.label}.`;
        nextSteps[runningIdx] = {
          ...doneStep,
          status: 'done',
          progress: 100,
          streamedResult: completionText,
          outputChunks: [...doneStep.outputChunks, completionText],
          completedAt: nowIso
        };

        if (currentMission.discoveryMissionId) {
          const disc = this.discovery.getMission(currentMission.discoveryMissionId);
          if (disc) {
            const added = this.discovery.addEvidence(disc.id, {
              claim: completionText,
              source: doneStep.seatName ?? doneStep.role,
              confidence: doneStep.routingConfidence ?? 0.9,
              stance: 'supporting',
              verified: true,
              tags: [doneStep.label.toLowerCase().replace(/\s+/g, '-')]
            });
            updatedEvidence.push({
              id: added.evidence.id,
              claim: added.evidence.claim,
              source: added.evidence.source,
              confidence: added.evidence.confidence
            });
            if (disc.status === 'active') {
              this.discovery.advanceStage(disc.id);
            }
          }
        }
      }

      let newlyAssignedSeatId: string | null = null;
      let newlyAssignedRole: string | null = null;
      let newlyAssignedStepId: string | null = null;
      let newlyAssignedStepLabel: string | null = null;

      if (pendingIdx !== -1) {
        const nextStep = nextSteps[pendingIdx];
        if (pausedOnPinnedLogin) {
          const pinnedSeat = candidatePool.find((s) => s.id === nextStep.pinnedSeatId)!;
          const msg = `Paused on ${pinnedSeat.name} — awaiting 1-click sign-in in Floating Action Pill.`;
          nextSteps[pendingIdx] = {
            ...nextStep,
            seatId: pinnedSeat.id,
            seatName: pinnedSeat.name,
            autoRouted: false,
            status: 'running',
            progress: 25,
            streamedResult: msg,
            outputChunks: [...nextStep.outputChunks, msg],
            startedAt: nextStep.startedAt ?? nowIso
          };
        } else if (routingDecision && routingDecision.seatId) {
          newlyAssignedSeatId = routingDecision.seatId;
          newlyAssignedRole = nextStep.role;
          newlyAssignedStepId = nextStep.id;
          newlyAssignedStepLabel = nextStep.label;
          const msg = `One Mind picked ${routingDecision.seatName} from pool and assigned "${nextStep.role}" for ${nextStep.label}…`;
          nextSteps[pendingIdx] = {
            ...nextStep,
            seatId: routingDecision.seatId,
            seatName: routingDecision.seatName,
            autoRouted: routingDecision.autoRouted,
            routingConfidence: routingDecision.confidence,
            routingLatencyMs: routingDecision.latencyMs,
            routingSource: routingDecision.source,
            status: 'running',
            progress: 62,
            streamedResult: msg,
            outputChunks: [...nextStep.outputChunks, msg],
            startedAt: nextStep.startedAt ?? nowIso
          };
        } else {
          const msg = `Waiting for a ready seat in Available Pool (${nextStep.requiredCapability})…`;
          nextSteps[pendingIdx] = {
            ...nextStep,
            status: 'running',
            progress: 35,
            routingConfidence: routingDecision?.confidence ?? null,
            routingLatencyMs: routingDecision?.latencyMs ?? null,
            routingSource: routingDecision?.source ?? null,
            streamedResult: msg,
            outputChunks: [...nextStep.outputChunks, msg],
            startedAt: nextStep.startedAt ?? nowIso
          };
        }
      }

      const allDone = nextSteps.every((s) => s.status === 'done');
      let finalRubric = currentMission.rubric;

      if (allDone) {
        if (currentMission.discoveryMissionId) {
          const disc = this.discovery.getMission(currentMission.discoveryMissionId);
          if (disc) {
            const { report } = this.discovery.generateReport(disc.id);
            updatedSummary = report.summary || updatedSummary;
            if (report.contradictions.length > 0) {
              updatedContradictions = report.contradictions;
            }
          }
        }
        finalRubric = await this.decisions.scoreEvidenceRubric({
          goal: currentMission.goal,
          summary: updatedSummary,
          evidence: updatedEvidence,
          contradictions: updatedContradictions
        });
      }

      const nextStatus: OneMindMission['status'] =
        currentMission.status === 'handed_off'
          ? 'handed_off'
          : allDone
            ? 'completed'
            : 'active';

      const updatedMission: OneMindMission = {
        ...currentMission,
        status: nextStatus,
        steps: nextSteps,
        summary: updatedSummary,
        evidence: updatedEvidence,
        contradictions: updatedContradictions,
        rubric: finalRubric,
        updatedAt: nowIso
      };

      const changedSeats: OneMindSeat[] = [];

      this.store.withTransaction(() => {
        if (releasedSeatId && releasedSeatId !== newlyAssignedSeatId) {
          const relSeat = this.store.getSeat(releasedSeatId);
          if (relSeat) {
            const updatedRel: OneMindSeat = {
              ...relSeat,
              status: 'ready',
              assignedRole: null,
              assignedStepId: null,
              stagedOverlay: 'In Pool · Waiting for One Mind',
              livePreview: 'Finished step and returned to Available Pool automatically.',
              updatedAt: nowIso
            };
            this.store.saveSeat(updatedRel);
            changedSeats.push(updatedRel);
          }
        }

        if (newlyAssignedSeatId && newlyAssignedRole && newlyAssignedStepId) {
          const assignedSeat = this.store.getSeat(newlyAssignedSeatId);
          if (assignedSeat) {
            const updatedAssigned: OneMindSeat = {
              ...assignedSeat,
              status: 'busy',
              assignedRole: newlyAssignedRole,
              assignedStepId: newlyAssignedStepId,
              stagedOverlay: `Staged as ${newlyAssignedRole}: ${newlyAssignedStepLabel}`,
              livePreview: `One Mind dynamically assigned this seat as ${newlyAssignedRole} for "${newlyAssignedStepLabel}". Streaming live response…`,
              updatedAt: nowIso
            };
            this.store.saveSeat(updatedAssigned);
            changedSeats.push(updatedAssigned);
          }
        }

        this.store.saveMission(updatedMission);
        if (queuedNeed) {
          this.store.saveNeedsYou(queuedNeed);
        }
      });

      for (const s of changedSeats) {
        this.emit({ type: 'onemind:seat_updated', seat: s });
      }
      this.emit({ type: 'onemind:mission_updated', mission: updatedMission });
      if (queuedNeed) {
        this.emit({ type: 'onemind:needs_you_updated', item: queuedNeed });
      }

      return {
        mission: updatedMission,
        seats: this.store.listSeats(currentMission.projectId),
        needsYou: this.store.listNeedsYou(currentMission.projectId, 'pending')
      };
    });
  }

  async streamMissionStep(
    missionId: string,
    stepId: string,
    chunk: string,
    progress?: number
  ): Promise<OneMindMission> {
    await this.ensureSeeded();
    const mission = this.store.getMission(missionId);
    if (!mission) {
      throw new Error(`Mission not found: ${missionId}`);
    }

    const idx = mission.steps.findIndex((s) => s.id === stepId);
    if (idx === -1) {
      throw new Error(`Mission step not found: ${stepId}`);
    }

    const nowIso = new Date().toISOString();
    const step = mission.steps[idx];
    const nextChunks = [...step.outputChunks, chunk];
    const nextStreamed = step.streamedResult
      ? `${step.streamedResult}\n${chunk}`
      : chunk;
    const nextProgress =
      typeof progress === 'number' && Number.isFinite(progress)
        ? Math.max(0, Math.min(100, progress))
        : step.progress;

    const nextSteps = mission.steps.map((s, i) =>
      i === idx
        ? {
            ...s,
            outputChunks: nextChunks,
            streamedResult: nextStreamed,
            progress: nextProgress
          }
        : s
    );

    const updated: OneMindMission = {
      ...mission,
      steps: nextSteps,
      updatedAt: nowIso
    };
    this.store.saveMission(updated);

    this.emit({
      type: 'onemind:step_stream',
      missionId: mission.id,
      stepId,
      chunk,
      progress: nextProgress
    });
    this.emit({ type: 'onemind:mission_updated', mission: updated });

    return updated;
  }

  async setStepSeat(
    missionId: string,
    stepId: string,
    seatId: string | null
  ): Promise<OneMindMission> {
    await this.ensureSeeded();
    const mission = this.store.getMission(missionId);
    if (!mission) {
      throw new Error(`Mission not found: ${missionId}`);
    }

    const idx = mission.steps.findIndex((s) => s.id === stepId);
    if (idx === -1) {
      throw new Error(`Mission step not found: ${stepId}`);
    }

    let pickedSeat: OneMindSeat | null = null;
    if (seatId !== null) {
      pickedSeat = this.store.getSeat(seatId);
      if (!pickedSeat) {
        throw new Error(`Seat not found: ${seatId}`);
      }
    }

    const nowIso = new Date().toISOString();
    const nextSteps = mission.steps.map((s, i) => {
      if (i !== idx) return s;
      if (!pickedSeat) {
        return {
          ...s,
          pinnedSeatId: null,
          autoRouted: true,
          ...(s.status === 'pending' ? { seatId: null, seatName: null } : {})
        };
      }
      return {
        ...s,
        pinnedSeatId: pickedSeat.id,
        seatId: pickedSeat.id,
        seatName: pickedSeat.name,
        autoRouted: false
      };
    });

    const updated: OneMindMission = {
      ...mission,
      steps: nextSteps,
      updatedAt: nowIso
    };
    this.store.saveMission(updated);
    this.emit({ type: 'onemind:mission_updated', mission: updated });
    return updated;
  }

  private async ensureArchitectureDepartment(projectId: string): Promise<void> {
    const depts = await this.backend.listDepartments(projectId);
    if (depts.some((d) => d.name === 'architecture')) return;

    if (this.ensureDepartment) {
      await this.ensureDepartment('architecture');
      return;
    }

    const pack = getWorkflowPack('software-company');
    const existingNames = new Set(depts.map((d) => d.name));
    for (const dept of pack.departments) {
      if (!existingNames.has(dept.name)) {
        await this.backend.createDepartment(
          {
            name: dept.name,
            description: dept.description,
            ownedPaths: dept.ownedPaths
          },
          projectId
        );
        existingNames.add(dept.name);
      }
    }
    for (const [key, content] of Object.entries(pack.brainTemplates)) {
      const doc = await this.backend.getBrainDoc(key, projectId);
      if (!doc) {
        const written = await this.backend.putBrainDoc(key, content, 'pack-bootstrap', projectId);
        this.emit({ type: 'brain:updated', doc: written });
      }
    }
  }

  async handoffMission(missionId: string): Promise<{
    mission: OneMindMission;
    buildMission: OneMindMission;
    swarmTask: TaskRecord;
  }> {
    return this.withMissionLock(missionId, async () => {
      await this.ensureSeeded();
      const mission = this.store.getMission(missionId);
      if (!mission) {
        throw new Error(`Mission not found: ${missionId}`);
      }

      // Idempotent repeat behavior
      if (mission.handoffSwarmTaskId) {
        const existingTask = await this.backend.getTask(mission.handoffSwarmTaskId);
        if (existingTask) {
          const allMissions = this.store.listMissions(mission.projectId);
          const existingBuild =
            allMissions.find(
              (m) =>
                m.id !== mission.id &&
                m.kind === 'build' &&
                m.handoffSwarmTaskId === mission.handoffSwarmTaskId
            ) ??
            (await this.createMission(
              { goal: `Build: ${mission.goal}`, kind: 'build' },
              mission.projectId
            )).mission;
          return {
            mission,
            buildMission: existingBuild,
            swarmTask: existingTask
          };
        }
      }

      await this.ensureArchitectureDepartment(mission.projectId);

      let swarmTask: TaskRecord;
      let updatedDisc: DiscoveryMission | null = null;

      const createSwarmTask = async (input: {
        title: string;
        department: string;
        target: string;
        outputKind: 'spec_doc';
        brief: string;
        brainKeys: string[];
      }) => {
        return this.backend.createTask(
          {
            kind: 'mission',
            title: input.title,
            department: input.department,
            target: input.target,
            outputKind: input.outputKind,
            brief: input.brief,
            brainKeys: input.brainKeys,
            createdBy: 'one-mind'
          },
          mission.projectId
        );
      };

      if (mission.discoveryMissionId && this.discovery.getMission(mission.discoveryMissionId)) {
        const handoffRes = await this.discovery.handoffToSoftwareSwarm(
          mission.discoveryMissionId,
          createSwarmTask
        );
        swarmTask = handoffRes.swarmMission;
        updatedDisc = handoffRes.mission;
      } else {
        const brief = [
          `# Handoff from One Mind Mission \`${mission.id}\``,
          '',
          `Goal: ${mission.goal}`,
          '',
          '## Summary',
          mission.summary,
          '',
          '## Evidence',
          ...mission.evidence.map(
            (e) => `- [${Math.round(e.confidence * 100)}%] ${e.claim} (${e.source})`
          ),
          '',
          '## Contradictions',
          ...(mission.contradictions.length > 0
            ? mission.contradictions.map((c) => `- ${c}`)
            : ['- None'])
        ].join('\n');

        swarmTask = await createSwarmTask({
          title: `Implement: ${mission.goal.slice(0, 80)}`,
          department: 'architecture',
          target: 'software-company',
          outputKind: 'spec_doc',
          brief,
          brainKeys: ['architecture']
        });
      }

      const nowIso = new Date().toISOString();
      const updatedMission: OneMindMission = {
        ...mission,
        status: 'handed_off',
        handoffSwarmTaskId: swarmTask.id,
        discoveryMissionId: updatedDisc?.id ?? mission.discoveryMissionId,
        updatedAt: nowIso
      };
      this.store.saveMission(updatedMission);

      const createdBuild = await this.createMission(
        { goal: `Build: ${mission.goal}`, kind: 'build' },
        mission.projectId
      );
      const buildMission: OneMindMission = {
        ...createdBuild.mission,
        handoffSwarmTaskId: swarmTask.id,
        updatedAt: new Date().toISOString()
      };
      this.store.saveMission(buildMission);

      this.emit({ type: 'task:updated', task: swarmTask });
      this.emit({ type: 'onemind:mission_updated', mission: updatedMission });
      this.emit({ type: 'onemind:mission_updated', mission: buildMission });
      if (swarmTask.status === 'queued') {
        this.onScheduleDispatch?.();
      }

      return {
        mission: updatedMission,
        buildMission,
        swarmTask
      };
    });
  }

  async saveMissionToKb(missionId: string): Promise<{
    mission: OneMindMission;
    brainDoc: BrainDoc;
  }> {
    await this.ensureSeeded();
    const mission = this.store.getMission(missionId);
    if (!mission) {
      throw new Error(`Mission not found: ${missionId}`);
    }

    const brainKey = `discovery-${mission.id}`;
    let discMarkdown = '';
    if (mission.discoveryMissionId) {
      const disc = this.discovery.getMission(mission.discoveryMissionId);
      if (disc) {
        const rep = disc.report ?? this.discovery.generateReport(disc.id).report;
        discMarkdown = rep.markdown;
      }
    }

    const lines = [
      `# ${mission.goal}`,
      '',
      `- Mission ID: \`${mission.id}\``,
      `- Kind: \`${mission.kind}\` | Status: \`${mission.status}\``,
      mission.rubric ? `- Quality Score: **${mission.rubric.label}** (${mission.rubric.rationale})` : '',
      '',
      '## Summary',
      mission.summary,
      '',
      '## Evidence',
      ...(mission.evidence.length > 0
        ? mission.evidence.map(
            (e) => `- [${Math.round(e.confidence * 100)}%] ${e.claim} — *${e.source}*`
          )
        : ['- No evidence items recorded.']),
      '',
      '## Contradictions',
      ...(mission.contradictions.length > 0
        ? mission.contradictions.map((c) => `- ${c}`)
        : ['- None detected.']),
      ...(discMarkdown ? ['', '---', '', discMarkdown] : [])
    ].filter((l) => l !== '');

    const brainDoc = await this.backend.putBrainDoc(
      brainKey,
      lines.join('\n'),
      'one-mind',
      mission.projectId
    );

    const updatedMission: OneMindMission = {
      ...mission,
      savedToKb: true,
      savedBrainKey: brainKey,
      updatedAt: new Date().toISOString()
    };
    this.store.saveMission(updatedMission);

    this.emit({ type: 'brain:updated', doc: brainDoc });
    this.emit({ type: 'onemind:mission_updated', mission: updatedMission });

    return {
      mission: updatedMission,
      brainDoc
    };
  }

  async listNeedsYou(
    status?: NeedsYouStatus | 'all',
    projectId?: string
  ): Promise<NeedsYouItemRecord[]> {
    const pid = await this.ensureSeeded(projectId);
    return this.store.listNeedsYou(pid, status);
  }

  async enqueueNeed(
    input: EnqueueNeedInput,
    projectId?: string
  ): Promise<NeedsYouItemRecord> {
    const pid = await this.ensureSeeded(projectId);
    const nowIso = new Date().toISOString();
    let safetyDecision: ToolSafetyDecision | null = null;
    let approvalId = input.approvalId ?? null;

    if (input.kind === 'tool' && input.toolName) {
      safetyDecision = await this.decisions.checkToolSafety({
        tool: input.toolName,
        tier: input.toolTier ?? 'exec',
        args: input.toolArgs ?? {},
        reason: input.label
      });

      const candidateApprovalId = approvalId ?? `approval-${randomUUID().slice(0, 8)}`;
      if (!this.toolBridge.getApproval(candidateApprovalId)) {
        const upserted = this.toolBridge.upsertPendingApproval({
          id: candidateApprovalId,
          tool: input.toolName,
          tier: input.toolTier ?? undefined,
          args: input.toolArgs ?? {},
          reason: input.label,
          createdAt: nowIso
        });
        approvalId = upserted.id;
      } else {
        approvalId = candidateApprovalId;
      }
    }

    const item: NeedsYouItemRecord = {
      id: input.id?.trim() || `need-${input.kind}-${randomUUID().slice(0, 8)}`,
      projectId: pid,
      kind: input.kind,
      status: 'pending',
      label: input.label,
      code: input.code ?? null,
      seatId: input.seatId ?? null,
      missionId: input.missionId ?? null,
      stepId: input.stepId ?? null,
      taskId: input.taskId ?? null,
      approvalId,
      toolName: input.toolName ?? null,
      toolTier: input.toolTier ?? null,
      toolArgs: input.toolArgs ?? null,
      safetyDecision,
      decisionNote: null,
      createdAt: nowIso,
      resolvedAt: null
    };

    this.store.saveNeedsYou(item);
    this.emit({ type: 'onemind:needs_you_updated', item });
    return item;
  }

  async resolveNeedsYou(
    id: string,
    approved: boolean,
    note?: string
  ): Promise<{ item: NeedsYouItemRecord; seat?: OneMindSeat }> {
    return this.withNeedsYouLock(id, async () => {
      await this.ensureSeeded();
      const item = this.store.getNeedsYou(id);
      if (!item) {
        throw new Error(`NeedsYou item not found: ${id}`);
      }
      if (item.status !== 'pending') {
        throw new Error(`NeedsYou item "${id}" is already ${item.status}`);
      }

      const nowIso = new Date().toISOString();
      let updatedSeat: OneMindSeat | undefined;
      let toolResult = item.toolResult;

      if ((item.kind === 'login' || item.kind === 'bot_check') && item.seatId) {
        const seat = this.store.getSeat(item.seatId);
        if (seat && approved) {
          updatedSeat = {
            ...seat,
            status: 'ready',
            assignedRole: null,
            assignedStepId: null,
            cooldownUntil: null,
            stagedOverlay: 'In Pool · Signed in & Ready',
            livePreview: 'Session verified and ready for One Mind assignment.',
            stageChecks: makeClearStageChecks(nowIso),
            updatedAt: nowIso
          };
          this.store.saveSeat(updatedSeat);
          this.emit({ type: 'onemind:seat_updated', seat: updatedSeat });
        }
      } else if (item.kind === 'tool') {
        if (approved) {
          if (item.approvalId) {
            const existingApproval = this.toolBridge.getApproval(item.approvalId);
            if (existingApproval) {
              if (existingApproval.status === 'pending') {
                const approvedReq = await this.toolBridge.approve(item.approvalId, note);
                toolResult = approvedReq.result;
              } else if (existingApproval.status === 'approved') {
                toolResult = existingApproval.result;
              } else {
                throw new Error(
                  `Approval request "${item.approvalId}" is already ${existingApproval.status}`
                );
              }
            } else if (item.toolName) {
              toolResult = await this.toolBridge.executeApprovedTool(
                item.toolName,
                item.toolArgs ?? {}
              );
            }
          } else if (item.toolName) {
            toolResult = await this.toolBridge.executeApprovedTool(
              item.toolName,
              item.toolArgs ?? {}
            );
          }
        } else if (item.approvalId) {
          const existingApproval = this.toolBridge.getApproval(item.approvalId);
          if (existingApproval && existingApproval.status === 'pending') {
            this.toolBridge.reject(item.approvalId, note);
          }
        }
      }

      if (item.taskId) {
        const task = await this.backend.getTask(item.taskId);
        if (task) {
          if (approved && task.assignedWorkerId) {
            const w = await this.backend.getWorker(task.assignedWorkerId);
            if (w && w.status === 'quarantined') {
              const unquarantined = await this.backend.unquarantineWorker(w.id);
              this.emit({ type: 'worker:updated', worker: unquarantined });
            }
          }
          const approveRes = await this.backend.approveTask(task.id, approved, note);
          this.emit({ type: 'task:updated', task: approveRes.task });
          for (const st of approveRes.spawnedSubtasks) {
            this.emit({ type: 'task:updated', task: st });
          }
          for (const bm of approveRes.boardMessages) {
            this.emit({ type: 'board:message', message: bm });
          }
          if (approved) {
            this.onScheduleDispatch?.();
          }
        }
      }

      const updatedItem: NeedsYouItemRecord = {
        ...item,
        status: approved ? 'approved' : 'rejected',
        toolResult,
        decisionNote: note ?? null,
        resolvedAt: nowIso
      };

      this.store.saveNeedsYou(updatedItem);
      this.emit({ type: 'onemind:needs_you_updated', item: updatedItem });

      return {
        item: updatedItem,
        ...(updatedSeat ? { seat: updatedSeat } : {})
      };
    });
  }

  async invokeTool(
    tool: string,
    args: Record<string, unknown> = {},
    reason?: string,
    projectId?: string
  ): Promise<{
    status: 'executed' | 'pending_approval';
    tool: string;
    tier: ToolTier;
    result?: unknown;
    approval?: ScopedApprovalRequest;
    safetyDecision?: ToolSafetyDecision;
    needsYouItem?: NeedsYouItemRecord;
  }> {
    const pid = await this.ensureSeeded(projectId);
    const invokeRes = await this.toolBridge.invoke(tool, args, reason);

    if (invokeRes.status === 'executed') {
      return invokeRes;
    }

    const safetyDecision = await this.decisions.checkToolSafety({
      tool: invokeRes.tool,
      tier: invokeRes.tier,
      args,
      reason
    });

    const nowIso = new Date().toISOString();
    const cmdCode =
      typeof args.command === 'string'
        ? args.command
        : typeof args.path === 'string'
          ? args.path
          : invokeRes.tool;

    const needsYouItem: NeedsYouItemRecord = {
      id: `need-tool-${invokeRes.approval!.id}`,
      projectId: pid,
      kind: 'tool',
      status: 'pending',
      label: reason?.trim() || `Approve ${invokeRes.tool}`,
      code: cmdCode,
      seatId: null,
      missionId: null,
      stepId: null,
      taskId: null,
      approvalId: invokeRes.approval!.id,
      toolName: invokeRes.tool,
      toolTier: invokeRes.tier,
      toolArgs: invokeRes.approval!.args,
      safetyDecision,
      decisionNote: null,
      createdAt: nowIso,
      resolvedAt: null
    };

    this.store.saveNeedsYou(needsYouItem);
    this.emit({ type: 'onemind:needs_you_updated', item: needsYouItem });

    return {
      ...invokeRes,
      safetyDecision,
      needsYouItem
    };
  }

  async resolveToolApproval(
    approvalId: string,
    approved: boolean,
    note?: string,
    projectId?: string
  ): Promise<{
    approval: ScopedApprovalRequest;
    item?: NeedsYouItemRecord;
  }> {
    const pid = await this.ensureSeeded(projectId);
    const linked = this.store
      .listNeedsYou(pid, 'pending')
      .find((n) => n.approvalId === approvalId);

    if (linked) {
      const resolved = await this.resolveNeedsYou(linked.id, approved, note);
      const approval = this.toolBridge.getApproval(approvalId);
      if (!approval) {
        throw new Error(`Approval request not found: "${approvalId}"`);
      }
      return { approval, item: resolved.item };
    }

    const approval = approved
      ? await this.toolBridge.approve(approvalId, note)
      : this.toolBridge.reject(approvalId, note);

    return { approval };
  }
}
