import type { ElectronContextBridge, ElectronIpcRenderer } from './electron-types.js';
import type {
  ContainerProfile,
  ContainerTaskCriteria,
  CreateContainerInput,
  UpdateContainerPatch,
} from './container-manager.js';
import type {
  BridgeStatusSummary,
  BridgeTaskRecord,
  BridgeTaskRequest,
  DesktopStageChecks,
  PageSnapshot,
} from './smart-bridge.js';

export interface OpenSeatLoginResult {
  ok: boolean;
  container: ContainerProfile;
}

export interface OpenSeatLoginPayload {
  containerId: string;
  partition: string;
  url: string;
}

export interface DesktopBridgeApi {
  hubUrl: string;
  listContainers: () => Promise<ContainerProfile[]>;
  createContainer: (input: CreateContainerInput) => Promise<ContainerProfile>;
  ensureContainer: (input: CreateContainerInput) => Promise<ContainerProfile>;
  updateContainer: (id: string, patch: UpdateContainerPatch) => Promise<ContainerProfile>;
  removeContainer: (id: string) => Promise<boolean>;
  clearCooldown: (id: string) => Promise<ContainerProfile>;
  releaseSeat: (id: string) => Promise<ContainerProfile>;
  openSeatLogin: (id: string) => Promise<OpenSeatLoginResult>;
  markSeatReady: (id: string) => Promise<ContainerProfile>;
  checkSeatStage: (id: string, snapshot?: PageSnapshot) => Promise<DesktopStageChecks>;
  selectBestContainer: (criteria?: ContainerTaskCriteria) => Promise<ContainerProfile | null>;
  stageTask: (request: BridgeTaskRequest) => Promise<BridgeTaskRecord>;
  startTask: (taskId: string) => Promise<BridgeTaskRecord>;
  resumeTask: (taskId: string) => Promise<BridgeTaskRecord>;
  completeTask: (taskId: string, deliverable: string) => Promise<BridgeTaskRecord>;
  failTask: (taskId: string, errorMessage: string) => Promise<BridgeTaskRecord>;
  listTasks: () => Promise<BridgeTaskRecord[]>;
  listNeedsYou: () => Promise<BridgeTaskRecord[]>;
  resolveNeedsYou: (taskId: string, approved: boolean) => Promise<BridgeTaskRecord>;
  getBridgeStatus: () => Promise<BridgeStatusSummary>;
  reportWebviewSnapshot: (
    containerId: string,
    snapshot: PageSnapshot
  ) => Promise<ContainerProfile | null>;
  copyText?: (text: string) => Promise<{ ok: boolean }>;
  onStagePrompt: (
    listener: (payload: { containerId: string; prompt: string }) => void
  ) => () => void;
  onSubmitPrompt: (listener: (payload: { containerId: string }) => void) => () => void;
  onOpenSeatLogin: (listener: (payload: OpenSeatLoginPayload) => void) => () => void;
}

export function exposeDesktopBridge(
  contextBridge: ElectronContextBridge,
  ipcRenderer: ElectronIpcRenderer
): void {
  const hubUrl =
    (typeof process !== 'undefined' ? process.env?.SELF_ENGINE_HUB_URL : undefined) ||
    'http://127.0.0.1:4040';

  const api: DesktopBridgeApi = {
    hubUrl,
    listContainers: () => ipcRenderer.invoke('containers:list') as Promise<ContainerProfile[]>,
    createContainer: (input) =>
      ipcRenderer.invoke('containers:create', input) as Promise<ContainerProfile>,
    ensureContainer: (input) =>
      ipcRenderer.invoke('containers:ensure', input) as Promise<ContainerProfile>,
    updateContainer: (id, patch) =>
      ipcRenderer.invoke('containers:update', id, patch) as Promise<ContainerProfile>,
    removeContainer: (id) =>
      ipcRenderer.invoke('containers:remove', id) as Promise<boolean>,
    clearCooldown: (id) =>
      ipcRenderer.invoke('containers:clear-cooldown', id) as Promise<ContainerProfile>,
    releaseSeat: (id) =>
      ipcRenderer.invoke('containers:release', id) as Promise<ContainerProfile>,
    openSeatLogin: (id) =>
      ipcRenderer.invoke('containers:open-login', id) as Promise<OpenSeatLoginResult>,
    markSeatReady: (id) =>
      ipcRenderer.invoke('containers:mark-ready', id) as Promise<ContainerProfile>,
    checkSeatStage: (id, snapshot) =>
      ipcRenderer.invoke('containers:check-stage', id, snapshot) as Promise<DesktopStageChecks>,
    selectBestContainer: (criteria) =>
      ipcRenderer.invoke('containers:select-best', criteria) as Promise<ContainerProfile | null>,
    stageTask: (request) =>
      ipcRenderer.invoke('bridge:stage-task', request) as Promise<BridgeTaskRecord>,
    startTask: (taskId) =>
      ipcRenderer.invoke('bridge:start-task', taskId) as Promise<BridgeTaskRecord>,
    resumeTask: (taskId) =>
      ipcRenderer.invoke('bridge:resume-task', taskId) as Promise<BridgeTaskRecord>,
    completeTask: (taskId, deliverable) =>
      ipcRenderer.invoke('bridge:complete-task', taskId, deliverable) as Promise<BridgeTaskRecord>,
    failTask: (taskId, errorMessage) =>
      ipcRenderer.invoke('bridge:fail-task', taskId, errorMessage) as Promise<BridgeTaskRecord>,
    listTasks: () => ipcRenderer.invoke('bridge:list-tasks') as Promise<BridgeTaskRecord[]>,
    listNeedsYou: () => ipcRenderer.invoke('bridge:list-needs-you') as Promise<BridgeTaskRecord[]>,
    resolveNeedsYou: (taskId, approved) =>
      ipcRenderer.invoke(
        'bridge:resolve-needs-you',
        taskId,
        approved
      ) as Promise<BridgeTaskRecord>,
    getBridgeStatus: () =>
      ipcRenderer.invoke('bridge:status') as Promise<BridgeStatusSummary>,
    reportWebviewSnapshot: (containerId, snapshot) =>
      ipcRenderer.invoke(
        'webview:snapshot',
        containerId,
        snapshot
      ) as Promise<ContainerProfile | null>,
    copyText: (text) =>
      ipcRenderer.invoke('clipboard:write-text', String(text ?? '')) as Promise<{ ok: boolean }>,
    onStagePrompt: (listener) => {
      const handler = (_event: unknown, payload: unknown) => {
        listener(payload as { containerId: string; prompt: string });
      };
      ipcRenderer.on('webview:stage-prompt', handler);
      return () => {
        ipcRenderer.removeListener?.('webview:stage-prompt', handler);
      };
    },
    onSubmitPrompt: (listener) => {
      const handler = (_event: unknown, payload: unknown) => {
        listener(payload as { containerId: string });
      };
      ipcRenderer.on('webview:submit-prompt', handler);
      return () => {
        ipcRenderer.removeListener?.('webview:submit-prompt', handler);
      };
    },
    onOpenSeatLogin: (listener) => {
      const handler = (_event: unknown, payload: unknown) => {
        listener(payload as OpenSeatLoginPayload);
      };
      ipcRenderer.on('webview:open-login', handler);
      return () => {
        ipcRenderer.removeListener?.('webview:open-login', handler);
      };
    },
  };

  contextBridge.exposeInMainWorld('selfEngineDesktop', api as unknown as Record<string, unknown>);
}

async function initPreload(): Promise<void> {
  if (typeof process === 'undefined' || !process.versions?.electron) return;
  const specifier = 'electron';
  const mod = (await import(/* @vite-ignore */ specifier)) as {
    contextBridge: ElectronContextBridge;
    ipcRenderer: ElectronIpcRenderer;
  };
  exposeDesktopBridge(mod.contextBridge, mod.ipcRenderer);
}

void initPreload();
