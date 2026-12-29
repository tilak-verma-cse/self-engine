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
} from './smart-bridge.js';

export interface DesktopBridgeApi {
  listContainers: () => Promise<ContainerProfile[]>;
  createContainer: (input: CreateContainerInput) => Promise<ContainerProfile>;
  updateContainer: (id: string, patch: UpdateContainerPatch) => Promise<ContainerProfile>;
  removeContainer: (id: string) => Promise<boolean>;
  clearCooldown: (id: string) => Promise<ContainerProfile>;
  selectBestContainer: (criteria?: ContainerTaskCriteria) => Promise<ContainerProfile | null>;
  stageTask: (request: BridgeTaskRequest) => Promise<BridgeTaskRecord>;
  startTask: (taskId: string) => Promise<BridgeTaskRecord>;
  resumeTask: (taskId: string) => Promise<BridgeTaskRecord>;
  completeTask: (taskId: string, deliverable: string) => Promise<BridgeTaskRecord>;
  failTask: (taskId: string, errorMessage: string) => Promise<BridgeTaskRecord>;
  listTasks: () => Promise<BridgeTaskRecord[]>;
  getBridgeStatus: () => Promise<BridgeStatusSummary>;
  onStagePrompt: (listener: (payload: { containerId: string; prompt: string }) => void) => void;
  onSubmitPrompt: (listener: (payload: { containerId: string }) => void) => void;
}

export function exposeDesktopBridge(
  contextBridge: ElectronContextBridge,
  ipcRenderer: ElectronIpcRenderer
): void {
  const api: DesktopBridgeApi = {
    listContainers: () => ipcRenderer.invoke('containers:list') as Promise<ContainerProfile[]>,
    createContainer: (input) =>
      ipcRenderer.invoke('containers:create', input) as Promise<ContainerProfile>,
    updateContainer: (id, patch) =>
      ipcRenderer.invoke('containers:update', id, patch) as Promise<ContainerProfile>,
    removeContainer: (id) =>
      ipcRenderer.invoke('containers:remove', id) as Promise<boolean>,
    clearCooldown: (id) =>
      ipcRenderer.invoke('containers:clear-cooldown', id) as Promise<ContainerProfile>,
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
    getBridgeStatus: () =>
      ipcRenderer.invoke('bridge:status') as Promise<BridgeStatusSummary>,
    onStagePrompt: (listener) => {
      ipcRenderer.on('webview:stage-prompt', (_event, payload) => {
        listener(payload as { containerId: string; prompt: string });
      });
    },
    onSubmitPrompt: (listener) => {
      ipcRenderer.on('webview:submit-prompt', (_event, payload) => {
        listener(payload as { containerId: string });
      });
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
