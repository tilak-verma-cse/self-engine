import {
  ContainerManager,
  ContainerProfile,
  ContainerProvider,
} from './container-manager.js';

export type BridgeTaskState =
  | 'staged'
  | 'running'
  | 'completed'
  | 'needs_user_action'
  | 'failed';

export type UserActionReason =
  | 'login_required'
  | 'captcha_detected'
  | 'bot_check_detected'
  | 'manual_review';

export interface PageSnapshot {
  url?: string;
  title?: string;
  bodyText?: string;
  htmlSnippet?: string;
}

export interface UserActionDetection {
  reason: UserActionReason;
  message: string;
}

export interface WebviewAdapter {
  stagePrompt(containerId: string, prompt: string): Promise<void>;
  inspectPage(containerId: string): Promise<PageSnapshot>;
  submitPrompt?(containerId: string): Promise<void>;
  readResponse?(containerId: string): Promise<string | null>;
}

export interface BridgeTaskRequest {
  taskId: string;
  title?: string;
  persona: string;
  role?: string;
  instructions: string;
  context?: string;
  requiredCapabilities?: string[];
  preferredCapabilities?: string[];
  preferredProvider?: ContainerProvider;
  targetContainerId?: string;
  hubCallbackUrl?: string;
}

export interface BridgeTaskRecord {
  taskId: string;
  containerId: string;
  provider: ContainerProvider;
  partition: string;
  state: BridgeTaskState;
  prompt: string;
  hubCallbackUrl?: string;
  createdAt: number;
  updatedAt: number;
  stagedAt?: number;
  startedAt?: number;
  completedAt?: number;
  actionReason?: UserActionReason;
  actionMessage?: string;
  deliverable?: string;
  error?: string;
  hubReported?: boolean;
}

export interface DeliverableReport {
  taskId: string;
  containerId: string;
  provider: ContainerProvider;
  state: BridgeTaskState;
  deliverable?: string;
  error?: string;
  actionReason?: UserActionReason;
  actionMessage?: string;
  timestamp: number;
}

export interface HubReportResult {
  ok: boolean;
  status?: number;
  error?: string;
}

export type HubCallbackReporter = (
  report: DeliverableReport,
  callbackUrl?: string
) => Promise<HubReportResult>;

export interface SmartBridgeOptions {
  containerManager: ContainerManager;
  adapter: WebviewAdapter;
  defaultHubCallbackUrl?: string;
  reportToHub?: HubCallbackReporter;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface BridgeStatusSummary {
  activeTaskId: string | null;
  state: BridgeTaskState | 'idle';
  containerId: string | null;
  message: string;
  actionReason?: UserActionReason;
}

export interface DesktopStageChecks {
  loginClear: boolean;
  captchaClear: boolean;
  botCheckClear: boolean;
  readyClear: boolean;
  passedCount: number;
  totalCount: 4;
  label: string;
  reason: UserActionReason | null;
  message: string | null;
}

const CAPTCHA_PATTERNS = [
  /\brecaptcha\b/i,
  /\bhcaptcha\b/i,
  /\bturnstile\b/i,
  /\baltcha\b/i,
  /\bcaptcha\b/i,
  /verify you are human/i,
  /i['’]?m not a robot/i,
  /are you (a )?human/i,
];

const BOT_CHECK_PATTERNS = [
  /checking your browser/i,
  /just a moment\.{0,3}/i,
  /cloudflare/i,
  /ddos-guard/i,
  /bot detection/i,
  /unusual traffic/i,
  /security check/i,
  /proof of work/i,
  /enable javascript and cookies to continue/i,
  /attention required/i,
];

const LOGIN_URL_PATTERNS = [
  /\/(login|signin|sign-in|log-in|auth)(\/|\?|$)/i,
  /accounts\.google\.com/i,
  /auth\.openai\.com/i,
  /auth0\.com/i,
];

const LOGIN_TEXT_PATTERNS = [
  /sign in to continue/i,
  /log in to continue/i,
  /please sign in/i,
  /please log in/i,
  /create an account or sign in/i,
  /enter your password/i,
];

/**
 * Detects login walls, CAPTCHAs, or anti-bot gates in a container page snapshot.
 * The Smart Bridge NEVER attempts to solve, click through, wait out, or bypass
 * any of these gates — it pauses cleanly and asks the user to act directly in
 * the visible container window.
 */
export function detectUserActionRequired(
  snapshot: PageSnapshot
): UserActionDetection | null {
  const url = snapshot.url ?? '';
  const combined = `${snapshot.title ?? ''}\n${snapshot.bodyText ?? ''}\n${snapshot.htmlSnippet ?? ''}`;

  for (const pattern of CAPTCHA_PATTERNS) {
    if (pattern.test(combined)) {
      return {
        reason: 'captcha_detected',
        message:
          'CAPTCHA verification detected. Automation paused — please complete the check directly in the container window, then click Resume.',
      };
    }
  }

  for (const pattern of BOT_CHECK_PATTERNS) {
    if (pattern.test(combined)) {
      return {
        reason: 'bot_check_detected',
        message:
          'Bot-check or security challenge detected. Automation paused — please complete it directly in the container window, then click Resume.',
      };
    }
  }

  for (const pattern of LOGIN_URL_PATTERNS) {
    if (pattern.test(url)) {
      return {
        reason: 'login_required',
        message:
          'Sign-in required for this container. Automation paused — please log in directly in the container window, then click Resume.',
      };
    }
  }

  for (const pattern of LOGIN_TEXT_PATTERNS) {
    if (pattern.test(combined)) {
      return {
        reason: 'login_required',
        message:
          'Sign-in prompt detected in this container. Automation paused — please log in directly in the container window, then click Resume.',
      };
    }
  }

  return null;
}

export function formatPersonaTaskPrompt(request: BridgeTaskRequest): string {
  const sections: string[] = [];

  sections.push(`# Persona\n${request.persona.trim()}`);

  if (request.role?.trim()) {
    sections.push(`# Role\n${request.role.trim()}`);
  }

  if (request.title?.trim()) {
    sections.push(`# Task\n${request.title.trim()}`);
  }

  sections.push(`# Instructions\n${request.instructions.trim()}`);

  if (request.context?.trim()) {
    sections.push(`# Context\n${request.context.trim()}`);
  }

  return sections.join('\n\n');
}

export class SmartBridge {
  private readonly containerManager: ContainerManager;
  private readonly adapter: WebviewAdapter;
  private readonly defaultHubCallbackUrl?: string;
  private readonly reportToHub?: HubCallbackReporter;
  private readonly fetchImpl?: typeof fetch;
  private readonly now: () => number;
  private readonly tasks = new Map<string, BridgeTaskRecord>();
  private readonly cachedSnapshots = new Map<string, PageSnapshot>();

  constructor(options: SmartBridgeOptions) {
    this.containerManager = options.containerManager;
    this.adapter = options.adapter;
    this.defaultHubCallbackUrl = options.defaultHubCallbackUrl;
    this.reportToHub = options.reportToHub;
    this.fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
    this.now = options.now ?? (() => Date.now());
  }

  async stageTask(request: BridgeTaskRequest): Promise<BridgeTaskRecord> {
    const container = this.resolveTargetContainer(request);
    if (!container) {
      throw new Error('No available container matches the requested capabilities.');
    }

    const prompt = formatPersonaTaskPrompt(request);
    const now = this.now();
    const record: BridgeTaskRecord = {
      taskId: request.taskId,
      containerId: container.id,
      provider: container.provider,
      partition: container.partition,
      state: 'staged',
      prompt,
      hubCallbackUrl: request.hubCallbackUrl ?? this.defaultHubCallbackUrl,
      createdAt: now,
      updatedAt: now,
    };

    const snapshot = await this.adapter.inspectPage(container.id);
    const detection = detectUserActionRequired(snapshot);
    if (detection) {
      this.pauseForUserAction(record, detection);
      this.tasks.set(record.taskId, record);
      await this.dispatchHubReport(record);
      return { ...record };
    }

    await this.adapter.stagePrompt(container.id, prompt);
    record.state = 'staged';
    record.stagedAt = this.now();
    record.updatedAt = record.stagedAt;
    this.containerManager.markBusy(container.id);
    this.tasks.set(record.taskId, record);
    return { ...record };
  }

  async startTask(taskId: string): Promise<BridgeTaskRecord> {
    const record = this.requireTask(taskId);
    if (record.state === 'needs_user_action') {
      return { ...record };
    }

    const snapshot = await this.adapter.inspectPage(record.containerId);
    const detection = detectUserActionRequired(snapshot);
    if (detection) {
      this.pauseForUserAction(record, detection);
      await this.dispatchHubReport(record);
      return { ...record };
    }

    if (this.adapter.submitPrompt) {
      await this.adapter.submitPrompt(record.containerId);
    }

    record.state = 'running';
    record.startedAt = this.now();
    record.updatedAt = record.startedAt;
    return { ...record };
  }

  async resumeTask(taskId: string): Promise<BridgeTaskRecord> {
    const record = this.requireTask(taskId);
    if (record.state !== 'needs_user_action') {
      return { ...record };
    }

    const snapshot = await this.adapter.inspectPage(record.containerId);
    const detection = detectUserActionRequired(snapshot);
    if (detection) {
      this.pauseForUserAction(record, detection);
      return { ...record };
    }

    this.containerManager.setStatus(record.containerId, 'ready');
    record.actionReason = undefined;
    record.actionMessage = undefined;

    await this.adapter.stagePrompt(record.containerId, record.prompt);
    record.state = 'staged';
    record.stagedAt = this.now();
    record.updatedAt = record.stagedAt;
    this.containerManager.markBusy(record.containerId);
    return { ...record };
  }

  async completeTask(taskId: string, deliverable: string): Promise<BridgeTaskRecord> {
    const record = this.requireTask(taskId);
    const now = this.now();
    record.state = 'completed';
    record.deliverable = deliverable;
    record.completedAt = now;
    record.updatedAt = now;
    record.actionReason = undefined;
    record.actionMessage = undefined;
    record.error = undefined;

    this.containerManager.recordSuccess(record.containerId);
    const reportResult = await this.dispatchHubReport(record);
    record.hubReported = reportResult.ok;
    return { ...record };
  }

  async failTask(
    taskId: string,
    errorMessage: string,
    cooldownMs?: number
  ): Promise<BridgeTaskRecord> {
    const record = this.requireTask(taskId);
    record.state = 'failed';
    record.error = errorMessage;
    record.updatedAt = this.now();

    this.containerManager.recordFailure(record.containerId, errorMessage, { cooldownMs });
    const reportResult = await this.dispatchHubReport(record);
    record.hubReported = reportResult.ok;
    return { ...record };
  }

  getTask(taskId: string): BridgeTaskRecord | undefined {
    const record = this.tasks.get(taskId);
    return record ? { ...record } : undefined;
  }

  listTasks(): BridgeTaskRecord[] {
    return Array.from(this.tasks.values()).map((r) => ({ ...r }));
  }

  listPendingUserActions(): BridgeTaskRecord[] {
    return Array.from(this.tasks.values())
      .filter((r) => r.state === 'needs_user_action')
      .map((r) => ({ ...r }));
  }

  setPageSnapshot(containerId: string, snapshot: PageSnapshot): void {
    const copy = { ...snapshot };
    this.cachedSnapshots.set(containerId, copy);
    const maybeStateful = this.adapter as WebviewAdapter & {
      setSnapshot?: (id: string, snap: PageSnapshot) => void;
    };
    if (typeof maybeStateful.setSnapshot === 'function') {
      maybeStateful.setSnapshot(containerId, copy);
    }
  }

  async evaluateStageChecks(containerId: string): Promise<DesktopStageChecks> {
    const inspected = await this.adapter.inspectPage(containerId);
    const hasInspectedContent = Boolean(
      inspected.url || inspected.title || inspected.bodyText || inspected.htmlSnippet
    );
    const snapshot = hasInspectedContent
      ? inspected
      : (this.cachedSnapshots.get(containerId) ?? inspected);

    const hasSnapshotContent = Boolean(
      snapshot.url || snapshot.title || snapshot.bodyText || snapshot.htmlSnippet
    );
    const detection = detectUserActionRequired(snapshot);
    const container = this.containerManager.getContainer(containerId);

    const loginClear =
      detection?.reason !== 'login_required' &&
      (hasSnapshotContent || container?.status !== 'needs_login');
    const captchaClear = detection?.reason !== 'captcha_detected';
    const botCheckClear = detection?.reason !== 'bot_check_detected';
    const readyClear =
      loginClear &&
      captchaClear &&
      botCheckClear &&
      container?.status !== 'cooldown' &&
      container?.status !== 'error';

    const passedCount = [loginClear, captchaClear, botCheckClear, readyClear].filter(Boolean).length;
    const reason: UserActionReason | null =
      detection?.reason ??
      (!loginClear ? 'login_required' : !readyClear ? 'manual_review' : null);
    const message: string | null =
      detection?.message ??
      (!loginClear
        ? container?.lastError ??
          'Sign-in required for this container. Automation paused — please log in directly in the container window, then click Resume.'
        : !readyClear
          ? container?.lastError ?? 'Container is currently unavailable.'
          : null);

    return {
      loginClear,
      captchaClear,
      botCheckClear,
      readyClear,
      passedCount,
      totalCount: 4,
      label: `${passedCount}/4 checks clear`,
      reason,
      message,
    };
  }

  getStatusSummary(): BridgeStatusSummary {
    const all = Array.from(this.tasks.values()).sort((a, b) => b.updatedAt - a.updatedAt);
    const paused = all.find((t) => t.state === 'needs_user_action');
    if (paused) {
      return {
        activeTaskId: paused.taskId,
        state: 'needs_user_action',
        containerId: paused.containerId,
        message:
          paused.actionMessage ??
          'Action required directly in the container window before resuming.',
        actionReason: paused.actionReason,
      };
    }

    const active = all.find((t) => t.state === 'running' || t.state === 'staged');
    if (active) {
      return {
        activeTaskId: active.taskId,
        state: active.state,
        containerId: active.containerId,
        message:
          active.state === 'running'
            ? `Running task ${active.taskId} in ${active.containerId}`
            : `Prompt staged in ${active.containerId} (ready to send)`,
      };
    }

    return {
      activeTaskId: null,
      state: 'idle',
      containerId: null,
      message: 'Smart Bridge idle — select a container or stage a task.',
    };
  }

  private resolveTargetContainer(request: BridgeTaskRequest): ContainerProfile | null {
    if (request.targetContainerId) {
      return this.containerManager.getContainer(request.targetContainerId) ?? null;
    }
    return this.containerManager.selectBestContainer({
      requiredCapabilities: request.requiredCapabilities,
      preferredCapabilities: request.preferredCapabilities,
      preferredProvider: request.preferredProvider,
    });
  }

  private pauseForUserAction(
    record: BridgeTaskRecord,
    detection: UserActionDetection
  ): void {
    record.state = 'needs_user_action';
    record.actionReason = detection.reason;
    record.actionMessage = detection.message;
    record.updatedAt = this.now();

    if (detection.reason === 'login_required') {
      this.containerManager.setStatus(record.containerId, 'needs_login', detection.message);
    } else {
      this.containerManager.setStatus(record.containerId, 'ready', detection.message);
    }
  }

  private async dispatchHubReport(record: BridgeTaskRecord): Promise<HubReportResult> {
    const payload: DeliverableReport = {
      taskId: record.taskId,
      containerId: record.containerId,
      provider: record.provider,
      state: record.state,
      deliverable: record.deliverable,
      error: record.error,
      actionReason: record.actionReason,
      actionMessage: record.actionMessage,
      timestamp: this.now(),
    };

    if (this.reportToHub) {
      return this.reportToHub(payload, record.hubCallbackUrl);
    }

    if (record.hubCallbackUrl && this.fetchImpl) {
      try {
        const res = await this.fetchImpl(record.hubCallbackUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        return { ok: res.ok, status: res.status };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    return { ok: false, error: 'No Hub callback configured' };
  }

  private requireTask(taskId: string): BridgeTaskRecord {
    const record = this.tasks.get(taskId);
    if (!record) {
      throw new Error(`Bridge task "${taskId}" not found.`);
    }
    return record;
  }
}
