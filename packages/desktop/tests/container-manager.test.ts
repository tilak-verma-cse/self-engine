import { describe, expect, it, vi } from 'vitest';
import {
  ALL_PROVIDERS,
  buildContainerPartition,
  ContainerManager,
  PROVIDER_DEFAULTS,
} from '../src/container-manager.js';
import {
  DeliverableReport,
  detectUserActionRequired,
  formatPersonaTaskPrompt,
  PageSnapshot,
  SmartBridge,
  WebviewAdapter,
} from '../src/smart-bridge.js';
import {
  createDesktopShell,
  registerDesktopIpcHandlers,
  RendererWebviewAdapter,
} from '../src/main.js';
import type { ElectronBrowserWindow, ElectronModule } from '../src/electron-types.js';

function createMockAdapter(
  initialSnapshot: PageSnapshot = { url: 'https://claude.ai/new', title: 'Claude' }
): WebviewAdapter & {
  staged: Array<{ containerId: string; prompt: string }>;
  submitted: string[];
  setSnapshot: (snapshot: PageSnapshot) => void;
} {
  let currentSnapshot = initialSnapshot;
  const staged: Array<{ containerId: string; prompt: string }> = [];
  const submitted: string[] = [];

  return {
    staged,
    submitted,
    setSnapshot(snapshot: PageSnapshot) {
      currentSnapshot = snapshot;
    },
    async stagePrompt(containerId: string, prompt: string) {
      staged.push({ containerId, prompt });
    },
    async inspectPage() {
      return currentSnapshot;
    },
    async submitPrompt(containerId: string) {
      submitted.push(containerId);
    },
  };
}

describe('ContainerManager', () => {
  it('creates all 6 default providers with expected URLs and isolated partitions', () => {
    const manager = ContainerManager.createDefaultContainers();
    const list = manager.listContainers();

    expect(list).toHaveLength(6);
    expect(ALL_PROVIDERS).toEqual([
      'gemini',
      'chatgpt',
      'claude',
      'perplexity',
      'notebooklm',
      'grok',
    ]);

    const expectedUrls: Record<string, string> = {
      gemini: 'https://gemini.google.com',
      chatgpt: 'https://chatgpt.com',
      claude: 'https://claude.ai',
      perplexity: 'https://www.perplexity.ai',
      notebooklm: 'https://notebooklm.google.com',
      grok: 'https://grok.com',
    };

    for (const provider of ALL_PROVIDERS) {
      expect(PROVIDER_DEFAULTS[provider].url).toBe(expectedUrls[provider]);
      const found = list.find((c) => c.provider === provider);
      expect(found).toBeDefined();
      expect(found?.url).toBe(expectedUrls[provider]);
      expect(found?.partition).toBe(`persist:container-${provider}-default`);
      expect(found?.status).toBe('ready');
    }
  });

  it('enforces isolated persist:container-<id> partitions across accounts', () => {
    const manager = new ContainerManager();
    const c1 = manager.createContainer({ id: 'claude-work', provider: 'claude' });
    const c2 = manager.createContainer({ id: 'claude-personal', provider: 'claude' });

    expect(c1.partition).toBe('persist:container-claude-work');
    expect(c2.partition).toBe('persist:container-claude-personal');
    expect(c1.partition).not.toBe(c2.partition);
    expect(() => buildContainerPartition('bad id/slash')).toThrow(/Invalid container id/);
  });

  it('auto-detects model/tier hints and login URLs', () => {
    const manager = new ContainerManager();
    manager.createContainer({ id: 'gemini-main', provider: 'gemini' });

    const updated = manager.autoDetectModel('gemini-main', {
      url: 'https://gemini.google.com/app',
      title: 'Gemini 2.5 Pro',
      bodyText: 'You are using Gemini 2.5 Pro',
    });
    expect(updated.detectedModel).toBe('Gemini 2.5 Pro');
    expect(updated.detectedTier).toBe('Pro');
    expect(updated.tierRank).toBeGreaterThan(PROVIDER_DEFAULTS.gemini.baseTierRank);

    const needsLogin = manager.autoDetectModel('gemini-main', {
      url: 'https://accounts.google.com/signin/v2',
    });
    expect(needsLogin.status).toBe('needs_login');
  });

  it('routes tasks via selectBestContainer respecting capabilities, tier, and cooldowns', () => {
    let clock = 1_000_000;
    const manager = new ContainerManager({
      now: () => clock,
      failureThreshold: 2,
      cooldownBaseMs: 30_000,
    });

    manager.createContainer({
      id: 'claude-code',
      provider: 'claude',
      detectedModel: 'Claude Sonnet',
      capabilities: ['Best for Code', 'Reasoning'],
    });
    manager.createContainer({
      id: 'chatgpt-code',
      provider: 'chatgpt',
      detectedModel: 'GPT-4o mini',
      capabilities: ['Best for Code', 'Reasoning'],
    });
    manager.createContainer({
      id: 'perplexity-res',
      provider: 'perplexity',
      detectedModel: 'Perplexity Pro',
      capabilities: ['Deep Research', 'Citations'],
    });

    // Strongest container matching 'Best for Code' should be claude-code
    const first = manager.selectBestContainer({ requiredCapabilities: ['Best for Code'] });
    expect(first?.id).toBe('claude-code');

    // Deep Research should pick perplexity-res
    const research = manager.selectBestContainer({ requiredCapabilities: ['Deep Research'] });
    expect(research?.id).toBe('perplexity-res');

    // After 2 failures, claude-code enters cooldown and router falls back to chatgpt-code
    manager.recordFailure('claude-code', 'rate limited');
    const afterOne = manager.getContainer('claude-code');
    expect(afterOne?.status).toBe('error');
    expect(afterOne?.failureCount).toBe(1);

    manager.recordFailure('claude-code', 'rate limited again');
    const afterTwo = manager.getContainer('claude-code');
    expect(afterTwo?.status).toBe('cooldown');
    expect(afterTwo?.cooldownUntil).toBe(clock + 30_000);

    const fallback = manager.selectBestContainer({ requiredCapabilities: ['Best for Code'] });
    expect(fallback?.id).toBe('chatgpt-code');

    // Advancing past cooldown transitions claude-code back to ready (still penalized by failureCount until success)
    clock += 30_001;
    expect(manager.getContainer('claude-code')?.status).toBe('ready');

    // Once a healthy request succeeds (or cooldown is cleared), claude-code retakes top priority
    manager.recordSuccess('claude-code');
    const recovered = manager.selectBestContainer({ requiredCapabilities: ['Best for Code'] });
    expect(recovered?.id).toBe('claude-code');
    expect(recovered?.status).toBe('ready');
  });

  it('supports manual clearCooldown and recordSuccess recovery', () => {
    const manager = new ContainerManager({ failureThreshold: 1, cooldownBaseMs: 60_000 });
    manager.createContainer({ id: 'grok-1', provider: 'grok' });

    manager.recordFailure('grok-1', 'timeout');
    expect(manager.getContainer('grok-1')?.status).toBe('cooldown');

    const cleared = manager.clearCooldown('grok-1');
    expect(cleared.status).toBe('ready');
    expect(cleared.failureCount).toBe(0);
    expect(cleared.cooldownUntil).toBeNull();

    manager.recordFailure('grok-1', 'temporary blip');
    const ok = manager.recordSuccess('grok-1');
    expect(ok.status).toBe('ready');
    expect(ok.failureCount).toBe(0);
    expect(ok.lastUsedAt).not.toBeNull();
  });
});

describe('SmartBridge', () => {
  it('formats persona + role + task prompts and stages them into the best container', async () => {
    const manager = ContainerManager.createDefaultContainers();
    const adapter = createMockAdapter({ url: 'https://claude.ai/new', title: 'Claude' });
    const reported: DeliverableReport[] = [];

    const bridge = new SmartBridge({
      containerManager: manager,
      adapter,
      defaultHubCallbackUrl: 'http://localhost:4040/api/deliverables',
      reportToHub: async (report) => {
        reported.push(report);
        return { ok: true, status: 200 };
      },
    });

    const formatted = formatPersonaTaskPrompt({
      taskId: 't-1',
      title: 'Audit auth module',
      persona: 'Senior Security Engineer',
      role: 'AppSec Reviewer',
      instructions: 'Inspect token handling and list risks.',
      context: 'Node 22 TypeScript backend',
    });
    expect(formatted).toContain('# Persona\nSenior Security Engineer');
    expect(formatted).toContain('# Role\nAppSec Reviewer');
    expect(formatted).toContain('# Task\nAudit auth module');

    const staged = await bridge.stageTask({
      taskId: 't-1',
      title: 'Audit auth module',
      persona: 'Senior Security Engineer',
      role: 'AppSec Reviewer',
      instructions: 'Inspect token handling and list risks.',
      requiredCapabilities: ['Best for Code'],
    });

    expect(staged.state).toBe('staged');
    expect(staged.containerId).toBe('claude-default');
    expect(staged.partition).toBe('persist:container-claude-default');
    expect(adapter.staged).toHaveLength(1);
    expect(adapter.staged[0].prompt).toContain('Senior Security Engineer');

    const running = await bridge.startTask('t-1');
    expect(running.state).toBe('running');
    expect(adapter.submitted).toEqual(['claude-default']);

    const completed = await bridge.completeTask('t-1', 'No critical vulnerabilities found.');
    expect(completed.state).toBe('completed');
    expect(completed.hubReported).toBe(true);
    expect(reported).toHaveLength(1);
    expect(reported[0].deliverable).toBe('No critical vulnerabilities found.');
    expect(manager.getContainer('claude-default')?.status).toBe('ready');
  });

  it('pauses cleanly with needs_user_action on login, CAPTCHA, and bot-check signals', async () => {
    expect(
      detectUserActionRequired({ url: 'https://accounts.google.com/signin' })?.reason
    ).toBe('login_required');
    expect(
      detectUserActionRequired({ bodyText: 'Please complete the reCAPTCHA to verify you are human' })
        ?.reason
    ).toBe('captcha_detected');
    expect(
      detectUserActionRequired({ title: 'Just a moment...', bodyText: 'Checking your browser' })
        ?.reason
    ).toBe('bot_check_detected');

    const manager = ContainerManager.createDefaultContainers();
    const adapter = createMockAdapter({
      url: 'https://www.perplexity.ai',
      title: 'Just a moment...',
      bodyText: 'Cloudflare security check: verify you are human',
    });
    const reportToHub = vi.fn(async () => ({ ok: true, status: 200 }));

    const bridge = new SmartBridge({
      containerManager: manager,
      adapter,
      reportToHub,
    });

    const paused = await bridge.stageTask({
      taskId: 't-captcha',
      persona: 'Researcher',
      instructions: 'Summarize recent AI papers',
      targetContainerId: 'perplexity-default',
    });

    expect(paused.state).toBe('needs_user_action');
    expect(paused.actionReason).toBe('captcha_detected');
    // Must NEVER stage or attempt to bypass the challenge
    expect(adapter.staged).toHaveLength(0);
    expect(adapter.submitted).toHaveLength(0);
    expect(reportToHub).toHaveBeenCalledTimes(1);

    const status = bridge.getStatusSummary();
    expect(status.state).toBe('needs_user_action');
    expect(status.activeTaskId).toBe('t-captcha');

    // Once user completes the check directly in the container window, resume succeeds
    adapter.setSnapshot({ url: 'https://www.perplexity.ai', title: 'Perplexity' });
    const resumed = await bridge.resumeTask('t-captcha');
    expect(resumed.state).toBe('staged');
    expect(adapter.staged).toHaveLength(1);
  });

  it('marks container needs_login when login wall is detected during staging', async () => {
    const manager = ContainerManager.createDefaultContainers();
    const adapter = createMockAdapter({
      url: 'https://chatgpt.com/auth/login',
      bodyText: 'Please sign in to continue',
    });

    const bridge = new SmartBridge({
      containerManager: manager,
      adapter,
    });

    const paused = await bridge.stageTask({
      taskId: 't-login',
      persona: 'Coder',
      instructions: 'Write unit tests',
      targetContainerId: 'chatgpt-default',
    });

    expect(paused.state).toBe('needs_user_action');
    expect(paused.actionReason).toBe('login_required');
    expect(manager.getContainer('chatgpt-default')?.status).toBe('needs_login');
    expect(adapter.staged).toHaveLength(0);
  });

  it('supports ensureContainer, releaseContainer, evaluateStageChecks, and listPendingUserActions', async () => {
    const manager = new ContainerManager();
    const created = manager.ensureContainer({
      id: 'seat-gemini-1',
      provider: 'gemini',
      label: 'Gemini #1',
      url: 'https://gemini.google.com',
      capabilities: ['Deep Research'],
    });
    expect(created.partition).toBe('persist:container-seat-gemini-1');
    expect(created.status).toBe('ready');

    // Idempotent update via ensureContainer
    const updated = manager.ensureContainer({
      id: 'seat-gemini-1',
      provider: 'gemini',
      label: 'Gemini #1 Pro',
      detectedTier: 'Pro',
      status: 'busy',
    });
    expect(updated.label).toBe('Gemini #1 Pro');
    expect(updated.status).toBe('busy');
    expect(updated.partition).toBe('persist:container-seat-gemini-1');
    expect(manager.listContainers()).toHaveLength(1);

    // releaseContainer resets status to ready and clears error/cooldown while keeping partition
    manager.recordFailure('seat-gemini-1', 'temp error', { cooldownMs: 60_000 });
    expect(manager.getContainer('seat-gemini-1')?.status).toBe('cooldown');
    const released = manager.releaseContainer('seat-gemini-1');
    expect(released.status).toBe('ready');
    expect(released.cooldownUntil).toBeNull();
    expect(released.lastError).toBeUndefined();
    expect(released.partition).toBe('persist:container-seat-gemini-1');

    // SmartBridge.evaluateStageChecks + listPendingUserActions
    const adapter = createMockAdapter({ url: 'https://gemini.google.com/app', title: 'Gemini' });
    const bridge = new SmartBridge({ containerManager: manager, adapter });

    const clearChecks = await bridge.evaluateStageChecks('seat-gemini-1');
    expect(clearChecks.passedCount).toBe(4);
    expect(clearChecks.label).toBe('4/4 checks clear');
    expect(clearChecks.readyClear).toBe(true);

    adapter.setSnapshot({
      url: 'https://gemini.google.com',
      bodyText: 'Please complete the reCAPTCHA to verify you are human',
    });
    const blockedChecks = await bridge.evaluateStageChecks('seat-gemini-1');
    expect(blockedChecks.captchaClear).toBe(false);
    expect(blockedChecks.readyClear).toBe(false);
    expect(blockedChecks.reason).toBe('captcha_detected');

    const paused = await bridge.stageTask({
      taskId: 't-pending-action',
      persona: 'Researcher',
      instructions: 'Inspect docs',
      targetContainerId: 'seat-gemini-1',
    });
    expect(paused.state).toBe('needs_user_action');
    const pending = bridge.listPendingUserActions();
    expect(pending).toHaveLength(1);
    expect(pending[0].taskId).toBe('t-pending-action');
  });
});

describe('registerDesktopIpcHandlers', () => {
  it('handles pool, login, stage check, needs-you, and webview snapshot IPC channels with mock ElectronModule', async () => {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const partitions: string[] = [];
    const sentMessages: Array<{ channel: string; payload: unknown }> = [];

    const mockWindow: ElectronBrowserWindow = {
      loadFile: vi.fn(),
      on: vi.fn(),
      webContents: {
        send: (channel: string, payload: unknown) => {
          sentMessages.push({ channel, payload });
        },
      },
    };

    const mockElectron: ElectronModule = {
      app: {
        whenReady: async () => undefined,
        on: vi.fn(),
        quit: vi.fn(),
      },
      BrowserWindow: vi.fn(() => mockWindow) as unknown as ElectronModule['BrowserWindow'],
      ipcMain: {
        handle: (channel, listener) => {
          handlers.set(channel, listener);
        },
      },
      session: {
        fromPartition: (partition) => {
          partitions.push(partition);
          return {
            setPermissionRequestHandler: vi.fn(),
          };
        },
      },
    };

    const containerManager = ContainerManager.createDefaultContainers();
    const adapter = new RendererWebviewAdapter(() => mockWindow);
    const smartBridge = new SmartBridge({ containerManager, adapter });

    registerDesktopIpcHandlers(mockElectron, containerManager, smartBridge, {
      adapter,
      getWindow: () => mockWindow,
    });

    const invoke = async <T = unknown>(channel: string, ...args: unknown[]): Promise<T> => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing handler for ${channel}`);
      return (await fn({}, ...args)) as T;
    };

    // containers:ensure
    const ensured = await invoke<{ id: string; partition: string; status: string }>(
      'containers:ensure',
      {
        id: 'seat-custom-1',
        provider: 'claude',
        label: 'Claude Custom',
        status: 'busy',
      }
    );
    expect(ensured.id).toBe('seat-custom-1');
    expect(ensured.partition).toBe('persist:container-seat-custom-1');
    expect(partitions).toContain('persist:container-seat-custom-1');

    // containers:release
    const released = await invoke<{ status: string }>('containers:release', 'seat-custom-1');
    expect(released.status).toBe('ready');

    // containers:open-login
    const openLoginRes = await invoke<{ ok: boolean; container: { id: string } }>(
      'containers:open-login',
      'seat-custom-1'
    );
    expect(openLoginRes.ok).toBe(true);
    expect(openLoginRes.container.id).toBe('seat-custom-1');
    expect(
      sentMessages.some(
        (m) =>
          m.channel === 'webview:open-login' &&
          (m.payload as { containerId: string }).containerId === 'seat-custom-1'
      )
    ).toBe(true);

    // webview:snapshot updates adapter snapshot and auto-detects model
    const snapUpdated = await invoke<{ detectedModel?: string; status: string }>(
      'webview:snapshot',
      'seat-custom-1',
      {
        url: 'https://claude.ai/chat',
        title: 'Claude Opus',
        bodyText: 'Claude 4 Opus ready',
      }
    );
    expect(snapUpdated.detectedModel).toBe('Claude Opus');
    expect((await adapter.inspectPage('seat-custom-1')).title).toBe('Claude Opus');

    // containers:check-stage marks needs_login when login wall snapshot is supplied, then clears when clean
    const blockedStage = await invoke<{
      loginClear: boolean;
      readyClear: boolean;
      reason: string | null;
    }>('containers:check-stage', 'seat-custom-1', {
      url: 'https://accounts.google.com/signin',
      bodyText: 'Please sign in to continue',
    });
    expect(blockedStage.loginClear).toBe(false);
    expect(blockedStage.reason).toBe('login_required');
    expect(containerManager.getContainer('seat-custom-1')?.status).toBe('needs_login');

    // Stage a task while login wall is active -> bridge:list-needs-you surfaces it
    const pausedTask = await invoke<{ state: string; taskId: string }>('bridge:stage-task', {
      taskId: 'ipc-task-1',
      persona: 'Architect',
      instructions: 'Design system',
      targetContainerId: 'seat-custom-1',
    });
    expect(pausedTask.state).toBe('needs_user_action');

    const needsList = await invoke<Array<{ taskId: string }>>('bridge:list-needs-you');
    expect(needsList.map((t) => t.taskId)).toContain('ipc-task-1');

    // containers:mark-ready restores status to ready
    const markedReady = await invoke<{ status: string }>('containers:mark-ready', 'seat-custom-1');
    expect(markedReady.status).toBe('ready');

    // Clean stage check passes 4/4
    const cleanStage = await invoke<{ passedCount: number; label: string }>(
      'containers:check-stage',
      'seat-custom-1',
      {
        url: 'https://claude.ai/new',
        title: 'Claude',
        bodyText: 'Ready for your prompt',
      }
    );
    expect(cleanStage.passedCount).toBe(4);
    expect(cleanStage.label).toBe('4/4 checks clear');

    // bridge:resolve-needs-you (approved = true -> resumes task to staged)
    const resumed = await invoke<{ state: string }>(
      'bridge:resolve-needs-you',
      'ipc-task-1',
      true
    );
    expect(resumed.state).toBe('staged');

    // Stage second task and dismiss via bridge:resolve-needs-you (approved = false -> failed)
    await invoke('webview:snapshot', 'gemini-default', {
      url: 'https://accounts.google.com/signin',
      bodyText: 'Sign in to continue',
    });
    await invoke('bridge:stage-task', {
      taskId: 'ipc-task-2',
      persona: 'Researcher',
      instructions: 'Check docs',
      targetContainerId: 'gemini-default',
    });
    const dismissed = await invoke<{ state: string; error?: string }>(
      'bridge:resolve-needs-you',
      'ipc-task-2',
      false
    );
    expect(dismissed.state).toBe('failed');
    expect(dismissed.error).toBe('Dismissed by user');

    // clipboard:write-text returns { ok: false } when clipboard is unavailable
    const noClip = await invoke<{ ok: boolean }>('clipboard:write-text', 'https://example.com');
    expect(noClip.ok).toBe(false);

    // clipboard:write-text writes text when electron.clipboard is available
    const written: string[] = [];
    const handlersWithClip = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const clipElectron: ElectronModule = {
      ...mockElectron,
      ipcMain: {
        handle: (channel, listener) => {
          handlersWithClip.set(channel, listener);
        },
      },
      clipboard: {
        writeText: (text: string) => {
          written.push(text);
        },
      },
    };
    registerDesktopIpcHandlers(clipElectron, containerManager, smartBridge, {
      adapter,
      getWindow: () => mockWindow,
    });
    const clipRes = (await handlersWithClip.get('clipboard:write-text')!(
      {},
      'https://accounts.google.com/o/oauth2/auth'
    )) as { ok: boolean };
    expect(clipRes.ok).toBe(true);
    expect(written).toEqual(['https://accounts.google.com/o/oauth2/auth']);

    // clipboard:write-text rejects oversized payloads (> 64 KiB)
    const bigRes = (await handlersWithClip.get('clipboard:write-text')!(
      {},
      'x'.repeat(70 * 1024)
    )) as { ok: boolean };
    expect(bigRes.ok).toBe(false);
    expect(written).toHaveLength(1);
  });

  it('rejects path-traversal partition IDs and non-http(s) container URLs', () => {
    expect(() => buildContainerPartition('.')).toThrow(/Invalid container id/);
    expect(() => buildContainerPartition('..')).toThrow(/Invalid container id/);
    expect(() => buildContainerPartition('foo..bar')).toThrow(/Invalid container id/);

    const mgr = new ContainerManager();
    expect(() =>
      mgr.createContainer({
        id: 'safe-1',
        provider: 'gemini',
        url: 'javascript:alert(1)',
      })
    ).toThrow(/Unsupported container URL protocol/);
    expect(() =>
      mgr.createContainer({
        id: 'safe-2',
        provider: 'gemini',
        url: 'file:///etc/passwd',
      })
    ).toThrow(/Unsupported container URL protocol/);

    const created = mgr.createContainer({
      id: 'safe-3',
      provider: 'gemini',
      url: 'https://gemini.google.com',
    });
    expect(created.url).toBe('https://gemini.google.com');
    expect(() => mgr.updateProfile('safe-3', { url: 'data:text/html,hi' })).toThrow(
      /Unsupported container URL protocol/
    );
  });

  it('hardens will-attach-webview, will-navigate, and partition permissions in createDesktopShell', () => {
    const wcListeners = new Map<string, (...args: unknown[]) => void>();
    const permissionHandlers: Array<
      (wc: unknown, permission: string, callback: (allow: boolean) => void) => void
    > = [];
    let windowOpenResult: { action: 'deny' | 'allow' } | undefined;

    class MockBrowserWindow {
      webContents = {
        send: vi.fn(),
        on: (event: string, listener: (...args: unknown[]) => void) => {
          wcListeners.set(event, listener);
        },
        setWindowOpenHandler: (
          handler: (details: { url: string }) => { action: 'deny' | 'allow' }
        ) => {
          windowOpenResult = handler({ url: 'https://evil.example' });
        },
      };
      loadFile = vi.fn(async () => undefined);
      on = vi.fn();
    }

    const mockElectron: ElectronModule = {
      app: { whenReady: vi.fn(async () => undefined), on: vi.fn(), quit: vi.fn() },
      BrowserWindow: MockBrowserWindow as unknown as ElectronModule['BrowserWindow'],
      ipcMain: { handle: vi.fn() },
      session: {
        fromPartition: () => ({
          setPermissionRequestHandler: (handler) => {
            permissionHandlers.push(handler);
          },
        }),
      },
    };

    const shell = createDesktopShell({
      electron: mockElectron,
      hubCallbackUrl: 'http://127.0.0.1:4040',
    });
    shell.createMainWindow();

    // Popups denied
    expect(windowOpenResult).toEqual({ action: 'deny' });

    // clipboard-read denied on container sessions
    let allowClipRead = true;
    let allowNotifications = false;
    permissionHandlers[0]!({}, 'clipboard-read', (ok) => {
      allowClipRead = ok;
    });
    permissionHandlers[0]!({}, 'notifications', (ok) => {
      allowNotifications = ok;
    });
    expect(allowClipRead).toBe(false);
    expect(allowNotifications).toBe(true);

    // will-attach-webview hardening
    const attach = wcListeners.get('will-attach-webview')!;
    const prefs: Record<string, unknown> = {
      preload: '/tmp/evil.js',
      preloadURL: 'file:///tmp/evil.js',
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
      partition: 'persist:container-acct-work',
    };
    const evOk = { preventDefault: vi.fn() };
    attach(evOk, prefs, {
      src: 'https://gemini.google.com',
      partition: 'persist:container-acct-work',
    });
    expect(evOk.preventDefault).not.toHaveBeenCalled();
    expect(prefs.preload).toBeUndefined();
    expect(prefs.preloadURL).toBeUndefined();
    expect(prefs.nodeIntegration).toBe(false);
    expect(prefs.contextIsolation).toBe(true);
    expect(prefs.sandbox).toBe(true);

    // Reject javascript: src, persist:container-., persist:container-a..b, and evil params.partition
    const evJs = { preventDefault: vi.fn() };
    attach(evJs, {}, { src: 'javascript:alert(1)' });
    expect(evJs.preventDefault).toHaveBeenCalledTimes(1);

    const evDot = { preventDefault: vi.fn() };
    attach(evDot, { partition: 'persist:container-.' }, { src: 'https://gemini.google.com' });
    expect(evDot.preventDefault).toHaveBeenCalledTimes(1);

    const evMismatch = { preventDefault: vi.fn() };
    attach(
      evMismatch,
      { partition: 'persist:container-ok' },
      { src: 'https://gemini.google.com', partition: 'persist:evil' }
    );
    expect(evMismatch.preventDefault).toHaveBeenCalledTimes(1);

    // will-navigate blocks arbitrary file:// and external origins, allows hubCallbackUrl origin
    const nav = wcListeners.get('will-navigate')!;
    const evFile = { preventDefault: vi.fn() };
    nav(evFile, 'file:///tmp/evil.html');
    expect(evFile.preventDefault).toHaveBeenCalledTimes(1);

    const evExt = { preventDefault: vi.fn() };
    nav(evExt, 'https://evil.example/phish');
    expect(evExt.preventDefault).toHaveBeenCalledTimes(1);

    const evHub = { preventDefault: vi.fn() };
    nav(evHub, 'http://127.0.0.1:4040/api/auth/google/callback');
    expect(evHub.preventDefault).not.toHaveBeenCalled();
  });
});
