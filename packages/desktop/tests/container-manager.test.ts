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
});
