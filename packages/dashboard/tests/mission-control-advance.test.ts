import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MissionControlTab } from '../src/components/MissionControlTab';

/**
 * Minimal in-memory DOM shim sufficient for react-dom/client createRoot + click events
 * in Vitest's node test environment (no jsdom dependency required).
 */
function installMinimalDom() {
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
      this.dispatchEvent(new MiniEvent('click', { bubbles: true, cancelable: true }));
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

  const doc = new MiniDocument();
  const winListeners = new Map<string, Set<(ev: MiniEvent) => void>>();
  const win = {
    document: doc,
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
    HTMLIFrameElement: MiniIFrame,
    Element: MiniElement,
    Node: MiniNode,
    Text: MiniText,
    Event: MiniEvent,
    navigator: { userAgent: 'node' },
    location: { protocol: 'http:', host: '127.0.0.1:4174' },
  };
  doc.defaultView = win;

  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: win,
    document: doc,
    HTMLElement: MiniElement,
    HTMLIFrameElement: MiniIFrame,
    Element: MiniElement,
    Node: MiniNode,
    Text: MiniText,
    Event: MiniEvent,
  });

  return { doc, win };
}

describe('MissionControlTab handleAdvancePlan React 18 regression', () => {
  const originalGlobals = new Map<string, PropertyDescriptor | undefined>();
  const keys = [
    'IS_REACT_ACT_ENVIRONMENT',
    'window',
    'document',
    'HTMLElement',
    'HTMLIFrameElement',
    'Element',
    'Node',
    'Text',
    'Event',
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

  it('releases finished seats back to pool, assigns next step seat, triggers login pill, and auto-opens ResultsDrawer on completion', async () => {
    const { doc } = installMinimalDom();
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
          commandPaletteOpen: false,
        })
      );
    });

    // Expand plan first
    const showPlanBtn = container
      .querySelectorAll('button')
      .find((b) => b.textContent.trim() === 'Show plan');
    expect(showPlanBtn).toBeTruthy();
    await act(async () => {
      showPlanBtn!.click();
    });

    const getAssignedSeatNames = () => {
      const assignedGroup = container.querySelectorAll('.mc-pool-group')[0];
      return assignedGroup.querySelectorAll('.mc-seat-name').map((el) => el.textContent.trim());
    };

    // Initial mission starts with Step 2 running on Perplexity #1
    expect(getAssignedSeatNames()).toEqual(['Perplexity #1']);

    // Step forward: completes Step 2 (releases Perplexity #1) and assigns Step 3 (Build spec -> Claude #1)
    const getStepBtn = () =>
      container
        .querySelectorAll('button')
        .find((b) => /Step forward|All steps finished/.test(b.textContent));

    await act(async () => {
      getStepBtn()!.click();
    });

    expect(getAssignedSeatNames()).toEqual(['Claude #1']);

    // Step forward again: completes Step 3 (releases Claude #1), starts Step 4 (Critique / Reasoning),
    // and triggers ChatGPT #2 login approval in FloatingActionPill
    await act(async () => {
      getStepBtn()!.click();
    });

    expect(container.querySelectorAll('.mc-action-pill--visible').length).toBe(1);

    // Step forward final time: completes all steps and auto-opens ResultsDrawer after timeout
    await act(async () => {
      getStepBtn()!.click();
      await new Promise((r) => setTimeout(r, 220));
    });

    expect(container.querySelectorAll('.mc-drawer').length).toBe(1);

    await act(async () => {
      root.unmount();
    });
  });
});
