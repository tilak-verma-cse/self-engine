import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  NeedsYouItemRecord,
  OneMindMission,
  OneMindSeat,
  TaskRecord,
  WorkerProfile
} from '@self-engine/protocol';
import { buildWsUrl, getHubUrl, setHubUrl } from '../src/api';
import { MissionControlTab } from '../src/components/MissionControlTab';

function installMinimalDom(opts?: {
  protocol?: string;
  host?: string;
  selfEngineDesktop?: Record<string, unknown>;
}) {
  class MiniEvent {
    type: string;
    bubbles: boolean;
    cancelable: boolean;
    defaultPrevented = false;
    propagationStopped = false;
    target: unknown = null;
    currentTarget: unknown = null;
    constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
      this.type = type;
      this.bubbles = Boolean(init?.bubbles);
      this.cancelable = Boolean(init?.cancelable);
    }
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true;
    }
    stopPropagation() {
      this.propagationStopped = true;
    }
  }

  class MiniNode {
    nodeType: number;
    nodeName: string;
    parentNode: MiniNode | null = null;
    childNodes: MiniNode[] = [];
    ownerDocument: MiniDocument | null = null;
    private listeners = new Map<string, Set<(ev: MiniEvent) => void>>();

    constructor(nodeType: number, nodeName: string, doc: MiniDocument | null = null) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.ownerDocument = doc;
    }

    get firstChild(): MiniNode | null {
      return this.childNodes[0] ?? null;
    }
    get lastChild(): MiniNode | null {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get nextSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    get previousSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
    }

    appendChild<T extends MiniNode>(child: T): T {
      return this.insertBefore(child, null);
    }

    insertBefore<T extends MiniNode>(newNode: T, refNode: MiniNode | null): T {
      if (newNode.nodeType === 11) {
        const items = [...newNode.childNodes];
        for (const item of items) {
          this.insertBefore(item, refNode);
        }
        return newNode;
      }
      if (newNode.parentNode) {
        newNode.parentNode.removeChild(newNode);
      }
      newNode.parentNode = this;
      newNode.ownerDocument = this.ownerDocument;
      if (refNode === null) {
        this.childNodes.push(newNode);
      } else {
        const idx = this.childNodes.indexOf(refNode);
        if (idx === -1) {
          this.childNodes.push(newNode);
        } else {
          this.childNodes.splice(idx, 0, newNode);
        }
      }
      return newNode;
    }

    removeChild<T extends MiniNode>(child: T): T {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }

    contains(other: MiniNode | null): boolean {
      let curr = other;
      while (curr) {
        if (curr === this) return true;
        curr = curr.parentNode;
      }
      return false;
    }

    addEventListener(type: string, fn: (ev: MiniEvent) => void) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }

    removeEventListener(type: string, fn: (ev: MiniEvent) => void) {
      this.listeners.get(type)?.delete(fn);
    }

    dispatchEvent(ev: MiniEvent): boolean {
      if (!ev.target) ev.target = this;
      let curr: MiniNode | null = this;
      while (curr) {
        ev.currentTarget = curr;
        const set = curr.listeners.get(ev.type);
        if (set) {
          for (const fn of [...set]) {
            fn(ev);
          }
        }
        if (ev.propagationStopped || !ev.bubbles) break;
        curr = curr.parentNode;
      }
      return !ev.defaultPrevented;
    }

    get textContent(): string {
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(val: string) {
      this.childNodes = [];
      if (val !== '') {
        this.appendChild(new MiniText(String(val), this.ownerDocument));
      }
    }
  }

  class MiniText extends MiniNode {
    data: string;
    constructor(data: string, doc: MiniDocument | null = null) {
      super(3, '#text', doc);
      this.data = data;
    }
    get nodeValue(): string {
      return this.data;
    }
    set nodeValue(val: string) {
      this.data = String(val);
    }
    get textContent(): string {
      return this.data;
    }
    set textContent(val: string) {
      this.data = String(val);
    }
  }

  class MiniComment extends MiniNode {
    data: string;
    constructor(data: string, doc: MiniDocument | null = null) {
      super(8, '#comment', doc);
      this.data = data;
    }
  }

  class MiniFragment extends MiniNode {
    constructor(doc: MiniDocument | null = null) {
      super(11, '#document-fragment', doc);
    }
  }

  class MiniElement extends MiniNode {
    tagName: string;
    namespaceURI = 'http://www.w3.org/1999/xhtml';
    attributes = new Map<string, string>();
    style: Record<string, string> = {};
    value = '';
    disabled = false;

    constructor(tagName: string, doc: MiniDocument | null = null) {
      super(1, tagName.toUpperCase(), doc);
      this.tagName = tagName.toUpperCase();
    }

    get className(): string {
      return this.attributes.get('class') ?? '';
    }
    set className(val: string) {
      this.attributes.set('class', String(val));
    }

    setAttribute(name: string, val: string) {
      this.attributes.set(name, String(val));
      if (name === 'disabled') this.disabled = true;
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null;
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
      if (name === 'disabled') this.disabled = false;
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name);
    }
    focus() {}

    click() {
      if (this.disabled) return;
      const ev = new MiniEvent('click', { bubbles: true, cancelable: true });
      this.dispatchEvent(ev);
      if (!ev.defaultPrevented && this.tagName === 'BUTTON') {
        const typeAttr = (this.getAttribute('type') ?? 'submit').toLowerCase();
        if (typeAttr === 'submit') {
          let curr: MiniNode | null = this.parentNode;
          while (curr) {
            if (curr instanceof MiniElement && curr.tagName === 'FORM') {
              curr.dispatchEvent(new MiniEvent('submit', { bubbles: true, cancelable: true }));
              break;
            }
            curr = curr.parentNode;
          }
        }
      }
    }

    querySelectorAll(selector: string): MiniElement[] {
      const results: MiniElement[] = [];
      const classMatch = selector.startsWith('.') ? selector.slice(1) : null;
      const tagMatch = !classMatch ? selector.toUpperCase() : null;
      const walk = (node: MiniNode) => {
        for (const child of node.childNodes) {
          if (child instanceof MiniElement) {
            if (
              (classMatch && child.className.split(/\s+/).includes(classMatch)) ||
              (tagMatch && child.tagName === tagMatch)
            ) {
              results.push(child);
            }
            walk(child);
          }
        }
      };
      walk(this);
      return results;
    }
  }

  class MiniInputElement extends MiniElement {}
  class MiniIFrame extends MiniElement {}

  class MiniDocument extends MiniNode {
    body: MiniElement;
    documentElement: MiniElement;
    activeElement: MiniElement | null = null;
    defaultView: unknown = null;
    constructor() {
      super(9, '#document', null);
      this.ownerDocument = this;
      this.documentElement = new MiniElement('html', this);
      this.body = new MiniElement('body', this);
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
    }
    createElement(tag: string) {
      if (tag.toLowerCase() === 'input') {
        return new MiniInputElement(tag, this);
      }
      return new MiniElement(tag, this);
    }
    createElementNS(_ns: string, tag: string) {
      return new MiniElement(tag, this);
    }
    createTextNode(text: string) {
      return new MiniText(text, this);
    }
    createComment(text: string) {
      return new MiniComment(text, this);
    }
    createDocumentFragment() {
      return new MiniFragment(this);
    }
  }

  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storage.set(k, String(v));
    },
    removeItem: (k: string) => {
      storage.delete(k);
    },
    clear: () => {
      storage.clear();
    }
  };

  const doc = new MiniDocument();
  const winListeners = new Map<string, Set<(ev: MiniEvent) => void>>();
  const win: Record<string, unknown> = {
    document: doc,
    localStorage,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener(type: string, fn: (ev: MiniEvent) => void) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: MiniEvent) => void) {
      winListeners.get(type)?.delete(fn);
    },
    HTMLElement: MiniElement,
    HTMLInputElement: MiniInputElement,
    HTMLIFrameElement: MiniIFrame,
    Element: MiniElement,
    Node: MiniNode,
    Text: MiniText,
    Event: MiniEvent,
    navigator: { userAgent: 'node' },
    location: {
      protocol: opts?.protocol ?? 'http:',
      host: opts?.host ?? '127.0.0.1:4174'
    }
  };
  if (opts?.selfEngineDesktop !== undefined) {
    win.selfEngineDesktop = opts.selfEngineDesktop;
  }
  doc.defaultView = win;

  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: win,
    document: doc,
    HTMLElement: MiniElement,
    HTMLInputElement: MiniInputElement,
    HTMLIFrameElement: MiniIFrame,
    Element: MiniElement,
    Node: MiniNode,
    Text: MiniText,
    Event: MiniEvent
  });

  return { doc, win, localStorage };
}

function makeFixtureSeat(overrides: Partial<OneMindSeat> & { id: string; name: string }): OneMindSeat {
  const nowIso = new Date().toISOString();
  return {
    projectId: 'default',
    provider: 'Gemini',
    url: 'gemini.google.com',
    capabilities: ['Deep Research'],
    source: 'web',
    status: 'ready',
    tierRank: 85,
    assignedRole: null,
    assignedStepId: null,
    cooldownUntil: null,
    stagedOverlay: 'In Pool · Waiting for One Mind',
    livePreview: 'Ready in pool',
    stageChecks: {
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
    },
    workerId: null,
    containerId: overrides.id,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides
  };
}

function makeFixtureMission(overrides?: Partial<OneMindMission>): OneMindMission {
  const nowIso = new Date().toISOString();
  return {
    id: 'run-hub-1',
    projectId: 'default',
    goal: 'Hydrated Hub Discovery Goal',
    kind: 'discovery',
    status: 'active',
    discoveryMissionId: 'disc-1',
    handoffSwarmTaskId: null,
    steps: [
      {
        id: 'step-1',
        missionId: 'run-hub-1',
        orderIndex: 0,
        label: 'Explore',
        requiredCapability: 'Deep Research',
        role: 'Researcher',
        seatId: 'seat-gemini-hub',
        seatName: 'Hub Gemini #1',
        pinnedSeatId: null,
        autoRouted: true,
        routingConfidence: 0.94,
        routingLatencyMs: 120,
        routingSource: 'local-fallback',
        status: 'running',
        progress: 50,
        streamedResult: 'Hydrated step 1 streaming…',
        outputChunks: ['Hydrated step 1 streaming…'],
        startedAt: nowIso,
        completedAt: null
      },
      {
        id: 'step-2',
        missionId: 'run-hub-1',
        orderIndex: 1,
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
      }
    ],
    summary: 'Summary from Hub',
    evidence: [{ id: 'ev-1', claim: 'Claim A', source: 'Hub Gemini #1', confidence: 0.94 }],
    contradictions: [],
    rubric: {
      score: 4.8,
      label: 'Rubric 4.8/5',
      rationale: 'Strong',
      source: 'local-fallback',
      latencyMs: 5
    },
    savedToKb: false,
    savedBrainKey: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides
  };
}

describe('Dashboard API & MissionControlTab Hub Integration', () => {
  const originalGlobals = new Map<string, PropertyDescriptor | undefined>();
  const keys = [
    'IS_REACT_ACT_ENVIRONMENT',
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLIFrameElement',
    'Element',
    'Node',
    'Text',
    'Event',
    'fetch'
  ];

  beforeEach(() => {
    for (const key of keys) {
      originalGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    }
  });

  afterEach(() => {
    for (const key of keys) {
      const desc = originalGlobals.get(key);
      if (desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        delete (globalThis as Record<string, unknown>)[key];
      }
    }
  });

  it('resolves getHubUrl() and buildWsUrl() under file:// protocol with selfEngineDesktop.hubUrl and overrides', () => {
    installMinimalDom({
      protocol: 'file:',
      selfEngineDesktop: { hubUrl: 'http://127.0.0.1:4545/' }
    });

    expect(getHubUrl()).toBe('http://127.0.0.1:4545');
    expect(buildWsUrl(null)).toBe('ws://127.0.0.1:4545/ws/dashboard');
    expect(buildWsUrl('tok-1')).toBe('ws://127.0.0.1:4545/ws/dashboard?token=tok-1');

    // Explicit localStorage override via setHubUrl takes precedence
    setHubUrl('https://hub.example.com/');
    expect(getHubUrl()).toBe('https://hub.example.com');
    expect(buildWsUrl(null)).toBe('wss://hub.example.com/ws/dashboard');

    // Clearing override falls back to selfEngineDesktop.hubUrl
    setHubUrl(null);
    expect(getHubUrl()).toBe('http://127.0.0.1:4545');

    // Default fallback when selfEngineDesktop.hubUrl is unset under file://
    installMinimalDom({ protocol: 'file:', selfEngineDesktop: {} });
    expect(getHubUrl()).toBe('http://127.0.0.1:4040');
    expect(buildWsUrl(null)).toBe('ws://127.0.0.1:4040/ws/dashboard');
  });

  it('hydrates from /api/onemind/state, deduplicates workers, dispatches goals, advances steps, resolves NeedsYou & hub-task-*, and normalizes webview src', async () => {
    const ensureCalls: unknown[] = [];
    const openSeatLoginCalls: string[] = [];

    const { doc } = installMinimalDom({
      protocol: 'file:',
      selfEngineDesktop: {
        hubUrl: 'http://127.0.0.1:4040',
        ensureContainer: async (input: unknown) => {
          ensureCalls.push(input);
          return input;
        },
        openSeatLogin: async (id: string) => {
          openSeatLoginCalls.push(id);
          return { ok: true };
        }
      }
    });

    const seatGemini = makeFixtureSeat({
      id: 'seat-gemini-hub',
      name: 'Hub Gemini #1',
      provider: 'Gemini',
      url: 'gemini.google.com', // no scheme -> normalized to single https://
      status: 'busy',
      assignedRole: 'Researcher',
      assignedStepId: 'step-1',
      workerId: 'worker-linked-1'
    });
    const seatClaude = makeFixtureSeat({
      id: 'seat-claude-hub',
      name: 'Hub Claude #1',
      provider: 'Claude',
      url: 'https://claude.ai', // already has scheme -> no double https://
      status: 'ready'
    });

    const initialMission = makeFixtureMission();
    const initialNeed: NeedsYouItemRecord = {
      id: 'need-login-chatgpt',
      projectId: 'default',
      kind: 'login',
      status: 'pending',
      label: 'ChatGPT #2 needs login',
      code: 'login_required',
      seatId: 'seat-claude-hub',
      missionId: null,
      stepId: null,
      taskId: null,
      approvalId: null,
      toolName: null,
      toolTier: null,
      toolArgs: null,
      safetyDecision: null,
      decisionNote: null,
      createdAt: new Date().toISOString(),
      resolvedAt: null
    };

    const fetchCalls: Array<{ url: string; method: string; body?: unknown }> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      fetchCalls.push({ url, method, body });

      if (url.endsWith('/api/onemind/state') && method === 'GET') {
        return new Response(
          JSON.stringify({
            seats: [seatGemini, seatClaude],
            missions: [initialMission],
            needsYou: [initialNeed],
            decisionsEnabled: false
          }),
          { status: 200 }
        );
      }

      if (url.endsWith('/api/onemind/missions') && method === 'POST') {
        const createdMission = makeFixtureMission({
          id: 'run-new-2',
          goal: String(body.goal),
          steps: [
            {
              ...initialMission.steps[0],
              id: 'step-new-1',
              missionId: 'run-new-2',
              seatId: 'seat-gemini-hub',
              seatName: 'Hub Gemini #1'
            },
            {
              ...initialMission.steps[1],
              id: 'step-new-2',
              missionId: 'run-new-2'
            }
          ]
        });
        return new Response(
          JSON.stringify({
            mission: createdMission,
            seats: [seatGemini, seatClaude],
            needsYou: [initialNeed]
          }),
          { status: 201 }
        );
      }

      if (url.endsWith('/api/onemind/missions/run-new-2/advance') && method === 'POST') {
        const advancedMission = makeFixtureMission({
          id: 'run-new-2',
          goal: 'Compare local AI agent runtimes and build a benchmark',
          steps: [
            {
              ...initialMission.steps[0],
              id: 'step-new-1',
              missionId: 'run-new-2',
              status: 'done',
              progress: 100
            },
            {
              ...initialMission.steps[1],
              id: 'step-new-2',
              missionId: 'run-new-2',
              status: 'running',
              progress: 62,
              seatId: 'seat-claude-hub',
              seatName: 'Hub Claude #1'
            }
          ]
        });
        return new Response(
          JSON.stringify({
            mission: advancedMission,
            seats: [
              { ...seatGemini, status: 'ready', assignedRole: null, assignedStepId: null },
              { ...seatClaude, status: 'busy', assignedRole: 'Architect', assignedStepId: 'step-new-2' }
            ],
            needsYou: [initialNeed]
          }),
          { status: 200 }
        );
      }

      if (url.endsWith('/api/onemind/needs-you/need-login-chatgpt/resolve') && method === 'POST') {
        return new Response(
          JSON.stringify({
            item: { ...initialNeed, status: 'approved' },
            seat: { ...seatClaude, status: 'ready' }
          }),
          { status: 200 }
        );
      }

      if (url.endsWith('/api/tasks/task-hub-9/approve') && method === 'POST') {
        return new Response(
          JSON.stringify({
            task: { id: 'task-hub-9', status: 'queued' },
            spawnedSubtasks: []
          }),
          { status: 200 }
        );
      }

      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    });

    globalThis.fetch = mockFetch as unknown as typeof fetch;

    const nowIso = new Date().toISOString();
    const workers: WorkerProfile[] = [
      {
        id: 'worker-linked-1',
        projectId: 'default',
        name: 'Duplicate Linked Worker',
        deviceId: 'dev-1',
        ownerLabel: 'Owner',
        department: 'engineering',
        roles: ['engineer'],
        tier: 'frontier',
        provider: 'claude',
        model: 'claude-sonnet',
        maxContextTokens: 200000,
        status: 'idle',
        activeTaskId: null,
        cooldownUntil: null,
        failCount: 0,
        consecutiveFailures: 0,
        totalCompleted: 0,
        lastHeartbeatAt: nowIso,
        registeredAt: nowIso
      },
      {
        id: 'worker-remote-2',
        projectId: 'default',
        name: 'Remote Worker #2',
        deviceId: 'dev-2',
        ownerLabel: 'Owner',
        department: 'engineering',
        roles: ['engineer'],
        tier: 'standard',
        provider: 'gemini',
        model: 'gemini-2.5-pro',
        maxContextTokens: 200000,
        status: 'idle',
        activeTaskId: null,
        cooldownUntil: null,
        failCount: 0,
        consecutiveFailures: 0,
        totalCompleted: 0,
        lastHeartbeatAt: nowIso,
        registeredAt: nowIso
      }
    ];

    const tasks: TaskRecord[] = [
      {
        id: 'task-hub-9',
        projectId: 'default',
        kind: 'mission',
        parentTaskId: null,
        title: 'Approve Swarm Deployment',
        department: 'engineering',
        target: '@dept:engineering',
        minTier: 'standard',
        outputKind: 'spec_doc',
        brief: 'Deploy spec',
        brainKeys: [],
        contextBundleRef: null,
        allowedPaths: [],
        dependsOnTaskIds: [],
        status: 'pending_approval',
        assignedWorkerId: null,
        leaseExpiresAt: null,
        attemptCount: 0,
        maxRetries: 2,
        leaseTtlSec: 300,
        deliverableRef: null,
        verificationNotes: null,
        createdBy: 'cto',
        createdAt: nowIso,
        updatedAt: nowIso
      }
    ];

    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);

    await act(async () => {
      root.render(
        createElement(MissionControlTab, {
          workers,
          tasks,
          messages: [],
          onNotify: () => undefined,
          leftSidebarOpen: true,
          rightStageOpen: true,
          commandPaletteOpen: false
        })
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    // Hydrated from /api/onemind/state
    expect(fetchCalls.some((c) => c.url === 'http://127.0.0.1:4040/api/onemind/state')).toBe(true);
    expect(ensureCalls.length).toBeGreaterThanOrEqual(2);

    // Worker deduplication: Duplicate Linked Worker excluded, Remote Worker #2 included
    const seatNames = container.querySelectorAll('.mc-seat-name').map((el) => el.textContent.trim());
    expect(seatNames).toContain('Hub Gemini #1');
    expect(seatNames).toContain('Hub Claude #1');
    expect(seatNames).toContain('Remote Worker #2');
    expect(seatNames).not.toContain('Duplicate Linked Worker');

    // Single-https:// <webview> src normalization in Electron Right Stage
    const webviews = container.querySelectorAll('webview');
    expect(webviews.length).toBeGreaterThanOrEqual(2);
    const srcs = webviews.map((wv) => wv.getAttribute('src') ?? '');
    expect(srcs).toContain('https://gemini.google.com');
    expect(srcs).toContain('https://claude.ai');
    for (const src of srcs) {
      expect(src).toMatch(/^https:\/\/[^/]/);
    }

    // Dispatch a goal via prompt hint chip + Dispatch button -> POST /api/onemind/missions
    const hintChip = container
      .querySelectorAll('.mc-hint-chip')
      .find((b) => b.textContent.includes('Research + Benchmark'));
    expect(hintChip).toBeTruthy();
    await act(async () => {
      hintChip!.click();
    });

    const dispatchBtn = container
      .querySelectorAll('button')
      .find((b) => b.textContent.trim() === 'Dispatch');
    expect(dispatchBtn).toBeTruthy();
    await act(async () => {
      dispatchBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    const createMissionCall = fetchCalls.find(
      (c) => c.url === 'http://127.0.0.1:4040/api/onemind/missions' && c.method === 'POST'
    );
    expect(createMissionCall).toBeDefined();
    expect((createMissionCall!.body as { goal: string }).goal).toBe(
      'Compare local AI agent runtimes and build a benchmark'
    );

    // Advance plan -> POST /api/onemind/missions/run-new-2/advance
    const stepForwardBtn = container
      .querySelectorAll('button')
      .find((b) => b.textContent.trim() === 'Step forward');
    expect(stepForwardBtn).toBeTruthy();
    await act(async () => {
      stepForwardBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(
      fetchCalls.some(
        (c) =>
          c.url === 'http://127.0.0.1:4040/api/onemind/missions/run-new-2/advance' &&
          c.method === 'POST'
      )
    ).toBe(true);

    // Resolve persisted Needs You item -> POST /api/onemind/needs-you/:id/resolve
    const needChips = container.querySelectorAll('.mc-needs-chip');
    expect(needChips.length).toBe(2);

    const loginApproveBtn = needChips[0].querySelectorAll('button')[0];
    await act(async () => {
      loginApproveBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(
      fetchCalls.some(
        (c) =>
          c.url === 'http://127.0.0.1:4040/api/onemind/needs-you/need-login-chatgpt/resolve' &&
          c.method === 'POST' &&
          (c.body as { approved: boolean }).approved === true
      )
    ).toBe(true);
    expect(openSeatLoginCalls).toContain('seat-claude-hub');

    // Resolve hub-task-* item -> POST /api/tasks/:id/approve
    const remainingChips = container.querySelectorAll('.mc-needs-chip');
    expect(remainingChips.length).toBe(1);
    const taskApproveBtn = remainingChips[0].querySelectorAll('button')[0];
    await act(async () => {
      taskApproveBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(
      fetchCalls.some(
        (c) =>
          c.url === 'http://127.0.0.1:4040/api/tasks/task-hub-9/approve' &&
          c.method === 'POST' &&
          (c.body as { approved: boolean }).approved === true
      )
    ).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });

  it('gracefully falls back to local mode when fetch rejects', async () => {
    const { doc } = installMinimalDom({ protocol: 'http:' });
    globalThis.fetch = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;

    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);

    await act(async () => {
      root.render(
        createElement(MissionControlTab, {
          workers: [],
          tasks: [],
          messages: [],
          onNotify: () => undefined,
          leftSidebarOpen: true,
          rightStageOpen: false,
          commandPaletteOpen: false
        })
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    // Falls back to INITIAL_SEATS and INITIAL_MISSION cleanly
    const seatNames = container.querySelectorAll('.mc-seat-name').map((el) => el.textContent.trim());
    expect(seatNames).toContain('Gemini #1');
    expect(seatNames).toContain('Perplexity #1');
    expect(seatNames).toContain('Claude #1');

    const showPlanBtn = container
      .querySelectorAll('button')
      .find((b) => b.textContent.trim() === 'Show plan');
    expect(showPlanBtn).toBeTruthy();
    await act(async () => {
      showPlanBtn!.click();
    });
    expect(container.querySelectorAll('.mc-goal-quote')[0]?.textContent).toContain(
      'Research multi-container Web AI orchestration'
    );

    await act(async () => {
      root.unmount();
    });
  });
});
