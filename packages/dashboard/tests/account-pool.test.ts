import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OneMindSeat } from '@self-engine/protocol';
import { MissionControlTab } from '../src/components/MissionControlTab';

function installMinimalDom(opts?: { selfEngineDesktop?: Record<string, unknown> }) {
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
        for (const item of [...newNode.childNodes]) {
          this.insertBefore(item, refNode);
        }
        return newNode;
      }
      if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
      newNode.parentNode = this;
      newNode.ownerDocument = this.ownerDocument;
      if (refNode === null) {
        this.childNodes.push(newNode);
      } else {
        const idx = this.childNodes.indexOf(refNode);
        if (idx === -1) this.childNodes.push(newNode);
        else this.childNodes.splice(idx, 0, newNode);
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
          for (const fn of [...set]) fn(ev);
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
      if (val !== '') this.appendChild(new MiniText(String(val), this.ownerDocument));
    }
  }

  class MiniText extends MiniNode {
    data: string;
    constructor(data: string, doc: MiniDocument | null = null) {
      super(3, '#text', doc);
      this.data = data;
    }
    get nodeValue() {
      return this.data;
    }
    set nodeValue(val: string) {
      this.data = String(val);
    }
    get textContent() {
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

    get className() {
      return this.attributes.get('class') ?? '';
    }
    set className(val: string) {
      this.attributes.set('class', String(val));
    }

    setAttribute(name: string, val: string) {
      this.attributes.set(name, String(val));
      if (name === 'disabled') this.disabled = true;
    }
    getAttribute(name: string) {
      return this.attributes.get(name) ?? null;
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
      if (name === 'disabled') this.disabled = false;
    }
    hasAttribute(name: string) {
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
      return tag.toLowerCase() === 'input'
        ? new MiniInputElement(tag, this)
        : new MiniElement(tag, this);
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
    clear: () => storage.clear()
  };

  const doc = new MiniDocument();
  const win: Record<string, unknown> = {
    document: doc,
    localStorage,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener() {},
    removeEventListener() {},
    HTMLElement: MiniElement,
    HTMLInputElement: MiniInputElement,
    HTMLIFrameElement: MiniIFrame,
    Element: MiniElement,
    Node: MiniNode,
    Text: MiniText,
    Event: MiniEvent,
    navigator: { userAgent: 'node' },
    location: { protocol: 'file:', host: '' }
  };
  if (opts?.selfEngineDesktop) {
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

  return { doc, localStorage, storage };
}

function makeSeat(overrides: Partial<OneMindSeat> & { id: string; name: string }): OneMindSeat {
  const now = new Date().toISOString();
  return {
    projectId: 'default',
    provider: 'Gemini',
    url: 'https://gemini.google.com',
    capabilities: ['Deep Research'],
    source: 'web',
    status: 'ready',
    tierRank: 85,
    assignedRole: null,
    assignedStepId: null,
    cooldownUntil: null,
    stagedOverlay: 'Ready',
    livePreview: 'Ready',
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
      checkedAt: now
    },
    workerId: null,
    containerId: overrides.id,
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

function setReactInputValue(input: unknown, value: string) {
  const el = input as Record<string, unknown>;
  el.value = value;
  const propsKey = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const props = propsKey ? (el[propsKey] as { onChange?: (ev: { target: { value: string } }) => void }) : null;
  if (props?.onChange) {
    props.onChange({ target: { value } });
  }
}

describe('MissionControlTab Account Pool, Picker, Pillbox, and Copy Sign-in Link', () => {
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
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  });

  it('adds pool accounts, switches a tab webview partition, persists containerId, copies sign-in link, and removes accounts cleanly', async () => {
    const copiedTexts: string[] = [];
    const ensuredContainers: Array<{ id: string }> = [];
    const patchCalls: Array<{ url: string; body: { containerId?: string } }> = [];
    const notices: string[] = [];

    const { doc, storage } = installMinimalDom({
      selfEngineDesktop: {
        hubUrl: 'http://127.0.0.1:4040',
        ensureContainer: async (input: { id: string }) => {
          ensuredContainers.push(input);
          return input;
        },
        copyText: async (text: string) => {
          copiedTexts.push(text);
          return { ok: true };
        }
      }
    });

    const seats = [
      makeSeat({
        id: 'seat-gemini-1',
        name: 'Gemini #1',
        provider: 'Gemini',
        url: 'https://gemini.google.com',
        status: 'ready',
        containerId: 'acct-work' // Pre-assigned acct-* id should auto-surface in pillbox even with empty localStorage
      }),
      makeSeat({
        id: 'seat-claude-1',
        name: 'Claude #1',
        provider: 'Claude',
        url: 'https://claude.ai/login',
        status: 'needs_login',
        containerId: 'seat-claude-1'
      })
    ];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/api/onemind/state') && method === 'GET') {
        return new Response(
          JSON.stringify({ seats, missions: [], needsYou: [], decisionsEnabled: false }),
          { status: 200 }
        );
      }
      if (url.includes('/api/onemind/seats/') && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        patchCalls.push({ url, body });
        const seatId = decodeURIComponent(url.split('/').pop()!);
        const updated = {
          ...seats.find((s) => s.id === seatId)!,
          containerId: body.containerId
        };
        return new Response(JSON.stringify({ seat: updated }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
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
          onNotify: (_level, msg) => notices.push(msg),
          leftSidebarOpen: true,
          rightStageOpen: true,
          commandPaletteOpen: false
        })
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    // 1. Derived account pool surfaces `acct-work` even when localStorage was empty
    const pillboxText = container.querySelectorAll('.mc-account-pillbox')[0].textContent;
    expect(pillboxText).toContain('Work');
    expect(pillboxText).toContain('persist:container-acct-work');
    expect(pillboxText).toContain('Gemini #1');

    // Electron container reconciliation ensures both per-seat id and shared acct-work id
    expect(ensuredContainers.some((c) => c.id === 'seat-gemini-1')).toBe(true);
    expect(ensuredContainers.some((c) => c.id === 'acct-work')).toBe(true);

    // Initial webview partitions match seat.containerId
    const initialPartitions = container
      .querySelectorAll('webview')
      .map((w) => w.getAttribute('partition'));
    expect(initialPartitions).toContain('persist:container-acct-work');
    expect(initialPartitions).toContain('persist:container-seat-claude-1');

    // 2. Add a new account via "+ Add account" form
    const addBtn = container
      .querySelectorAll('button')
      .find((b) => b.textContent.trim() === '+ Add account');
    expect(addBtn).toBeTruthy();
    await act(async () => {
      addBtn!.click();
    });

    const inputs = container.querySelectorAll('.mc-account-input');
    expect(inputs.length).toBe(2);
    await act(async () => {
      setReactInputValue(inputs[0] as unknown as HTMLInputElement, 'Personal');
      setReactInputValue(inputs[1] as unknown as HTMLInputElement, 'me@example.com');
    });

    const submitAddBtn = container
      .querySelectorAll('button')
      .find((b) => b.textContent.trim() === 'Add');
    expect(submitAddBtn).toBeTruthy();
    await act(async () => {
      submitAddBtn!.click();
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(storage.get('se_account_pool_v1')).toContain('acct-personal');
    expect(ensuredContainers.some((c) => c.id === 'acct-personal')).toBe(true);
    expect(container.querySelectorAll('.mc-account-pillbox')[0].textContent).toContain('Personal');

    // 3. Switch Claude #1 tab to "Personal" account via its Acct picker button
    const claudeAcctBtn = container
      .querySelectorAll('button')
      .find((b) => b.getAttribute('aria-label') === 'Select account for Claude #1');
    expect(claudeAcctBtn).toBeTruthy();
    await act(async () => {
      claudeAcctBtn!.click();
    });

    const personalPickBtn = container
      .querySelectorAll('.mc-account-picker-bar')[0]
      .querySelectorAll('button')
      .find((b) => b.textContent.includes('Personal'));
    expect(personalPickBtn).toBeTruthy();
    await act(async () => {
      personalPickBtn!.click();
      await new Promise((r) => setTimeout(r, 15));
    });

    expect(patchCalls).toContainEqual({
      url: 'http://127.0.0.1:4040/api/onemind/seats/seat-claude-1',
      body: { containerId: 'acct-personal' }
    });
    const updatedPartitions = container
      .querySelectorAll('webview')
      .map((w) => w.getAttribute('partition'));
    expect(updatedPartitions).toContain('persist:container-acct-personal');

    // 4. Click "Copy link" on Claude #1 -> calls desktopBridge.copyText with login URL
    const copyBtns = container
      .querySelectorAll('button')
      .filter((b) => b.textContent.trim() === 'Copy link');
    expect(copyBtns.length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      copyBtns[1].click();
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(copiedTexts).toContain('https://claude.ai/login');
    expect(notices.some((n) => n.includes('Copied sign-in link for Claude #1'))).toBe(true);

    // 5. Remove "Personal" account -> resets Claude #1 back to isolated partition
    const removePersonalBtn = container
      .querySelectorAll('button')
      .find((b) => b.getAttribute('aria-label') === 'Remove account Personal');
    expect(removePersonalBtn).toBeTruthy();
    await act(async () => {
      removePersonalBtn!.click();
      await new Promise((r) => setTimeout(r, 15));
    });

    expect(patchCalls.some((c) => c.body.containerId === 'seat-claude-1')).toBe(true);
    expect(
      container.querySelectorAll('webview').map((w) => w.getAttribute('partition'))
    ).toContain('persist:container-seat-claude-1');

    await act(async () => {
      root.unmount();
    });
  });

  it('rejects blank account labels without modifying the pool', async () => {
    const notices: string[] = [];
    const { doc, storage } = installMinimalDom();
    globalThis.fetch = vi.fn(async () => {
      throw new Error('offline');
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
          onNotify: (_level, msg) => notices.push(msg),
          leftSidebarOpen: true,
          rightStageOpen: true,
          commandPaletteOpen: false
        })
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    const addBtn = container
      .querySelectorAll('button')
      .find((b) => b.textContent.trim() === '+ Add account');
    await act(async () => {
      addBtn!.click();
    });

    const submitAddBtn = container
      .querySelectorAll('button')
      .find((b) => b.textContent.trim() === 'Add');
    await act(async () => {
      submitAddBtn!.click();
    });

    expect(storage.get('se_account_pool_v1')).toBeUndefined();
    expect(notices.some((n) => n.includes('Enter a name for the account'))).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });

  it('hides account picker and copy link controls for remote Hub workers', async () => {
    const { doc } = installMinimalDom();
    globalThis.fetch = vi.fn(async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;

    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);

    await act(async () => {
      root.render(
        createElement(MissionControlTab, {
          workers: [
            {
              id: 'worker-cli-1',
              name: 'Remote CLI Worker',
              provider: 'claude-cli',
              model: 'claude-sonnet',
              tier: 'pro',
              roles: ['coder'],
              capabilities: ['code'],
              status: 'idle',
              deviceId: 'fedora-box',
              lastHeartbeat: new Date().toISOString()
            } as any
          ],
          tasks: [],
          messages: [],
          onNotify: () => {},
          leftSidebarOpen: true,
          rightStageOpen: true,
          commandPaletteOpen: false
        })
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    const remotePickerBtn = container
      .querySelectorAll('button')
      .find((b) => b.getAttribute('aria-label') === 'Select account for Remote CLI Worker');
    expect(remotePickerBtn).toBeUndefined();

    await act(async () => {
      root.unmount();
    });
  });

  it('ignores about:blank on copy link and recovers needs_login to ready in offline desktop mode', async () => {
    const copiedTexts: string[] = [];
    const checkedIds: string[] = [];
    const { doc } = installMinimalDom({
      selfEngineDesktop: {
        hubUrl: 'http://127.0.0.1:4040',
        ensureContainer: async (input: { id: string }) => input,
        copyText: async (text: string) => {
          copiedTexts.push(text);
          return { ok: true };
        },
        checkSeatStage: async (id: string) => {
          checkedIds.push(id);
          return {
            loginClear: true,
            captchaClear: true,
            botCheckClear: true,
            readyClear: true,
            passedCount: 4,
            totalCount: 4,
            label: '4/4 checks clear',
            reason: null,
            message: null
          };
        }
      }
    });

    globalThis.fetch = vi.fn(async () => {
      throw new Error('offline');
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
          onNotify: () => {},
          leftSidebarOpen: true,
          rightStageOpen: true,
          commandPaletteOpen: false
        })
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    // Simulate webview reporting about:blank before redirect finishes
    const wvs = container.querySelectorAll('webview');
    expect(wvs.length).toBeGreaterThan(0);
    const targetWv = wvs[0] as unknown as {
      getURL?: () => string;
      getTitle?: () => string;
      getAttribute: (name: string) => string | null;
      dispatchEvent: (ev: Event) => boolean;
    };
    const initialSrc = targetWv.getAttribute('src') ?? '';
    targetWv.getURL = () => 'about:blank';
    targetWv.getTitle = () => 'Loading';

    const copyBtns = container
      .querySelectorAll('button')
      .filter((b) => b.textContent.trim() === 'Copy link');
    await act(async () => {
      copyBtns[0].click();
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(copiedTexts[0]).toBe(initialSrc);
    expect(copiedTexts[0]).not.toBe('about:blank');

    // Now simulate webview finishing login on an https URL -> triggers checkSeatStage
    targetWv.getURL = () => 'https://gemini.google.com/app';
    await act(async () => {
      targetWv.dispatchEvent(new Event('did-finish-load'));
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(checkedIds.length).toBeGreaterThan(0);

    // And copying now captures the live URL from getURL()
    await act(async () => {
      copyBtns[0].click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(copiedTexts[1]).toBe('https://gemini.google.com/app');

    await act(async () => {
      root.unmount();
    });
  });
});
