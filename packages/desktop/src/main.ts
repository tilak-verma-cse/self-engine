import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ContainerManager,
  ContainerTaskCriteria,
  CreateContainerInput,
  UpdateContainerPatch,
} from './container-manager.js';
import {
  BridgeTaskRequest,
  PageSnapshot,
  SmartBridge,
  WebviewAdapter,
} from './smart-bridge.js';
import type { ElectronBrowserWindow, ElectronModule } from './electron-types.js';

export interface DesktopShellOptions {
  electron: ElectronModule;
  containerManager?: ContainerManager;
  adapter?: WebviewAdapter;
  hubCallbackUrl?: string;
}

export class RendererWebviewAdapter implements WebviewAdapter {
  private readonly getWindow: () => ElectronBrowserWindow | null;

  constructor(getWindow: () => ElectronBrowserWindow | null) {
    this.getWindow = getWindow;
  }

  async stagePrompt(containerId: string, prompt: string): Promise<void> {
    this.getWindow()?.webContents.send('webview:stage-prompt', { containerId, prompt });
  }

  async inspectPage(_containerId: string): Promise<PageSnapshot> {
    // Live inspection is reported by the renderer webview host over IPC;
    // default to an empty snapshot when no active webview has loaded yet.
    return {};
  }

  async submitPrompt(containerId: string): Promise<void> {
    this.getWindow()?.webContents.send('webview:submit-prompt', { containerId });
  }
}

export function registerDesktopIpcHandlers(
  electron: ElectronModule,
  containerManager: ContainerManager,
  smartBridge: SmartBridge
): void {
  const { ipcMain, session } = electron;

  const ensurePartition = (partition: string): void => {
    const sess = session.fromPartition(partition, { cache: true });
    sess.setPermissionRequestHandler?.((_wc, permission, callback) => {
      const allowed = new Set(['clipboard-read', 'clipboard-sanitized-write', 'notifications']);
      callback(allowed.has(permission));
    });
  };

  for (const container of containerManager.listContainers()) {
    ensurePartition(container.partition);
  }

  ipcMain.handle('containers:list', () => containerManager.listContainers());

  ipcMain.handle('containers:create', (_event, input) => {
    const created = containerManager.createContainer(input as CreateContainerInput);
    ensurePartition(created.partition);
    return created;
  });

  ipcMain.handle('containers:update', (_event, id, patch) => {
    return containerManager.updateProfile(String(id), patch as UpdateContainerPatch);
  });

  ipcMain.handle('containers:remove', (_event, id) => {
    return containerManager.removeContainer(String(id));
  });

  ipcMain.handle('containers:clear-cooldown', (_event, id) => {
    return containerManager.clearCooldown(String(id));
  });

  ipcMain.handle('containers:select-best', (_event, criteria) => {
    return containerManager.selectBestContainer((criteria ?? {}) as ContainerTaskCriteria);
  });

  ipcMain.handle('bridge:stage-task', (_event, request) => {
    return smartBridge.stageTask(request as BridgeTaskRequest);
  });

  ipcMain.handle('bridge:start-task', (_event, taskId) => {
    return smartBridge.startTask(String(taskId));
  });

  ipcMain.handle('bridge:resume-task', (_event, taskId) => {
    return smartBridge.resumeTask(String(taskId));
  });

  ipcMain.handle('bridge:complete-task', (_event, taskId, deliverable) => {
    return smartBridge.completeTask(String(taskId), String(deliverable));
  });

  ipcMain.handle('bridge:fail-task', (_event, taskId, errorMessage) => {
    return smartBridge.failTask(String(taskId), String(errorMessage));
  });

  ipcMain.handle('bridge:list-tasks', () => smartBridge.listTasks());
  ipcMain.handle('bridge:status', () => smartBridge.getStatusSummary());
}

export function createDesktopShell(options: DesktopShellOptions): {
  containerManager: ContainerManager;
  smartBridge: SmartBridge;
  createMainWindow: () => ElectronBrowserWindow;
} {
  const containerManager =
    options.containerManager ?? ContainerManager.createDefaultContainers();

  let mainWindow: ElectronBrowserWindow | null = null;
  const adapter =
    options.adapter ?? new RendererWebviewAdapter(() => mainWindow);

  const smartBridge = new SmartBridge({
    containerManager,
    adapter,
    defaultHubCallbackUrl: options.hubCallbackUrl,
  });

  registerDesktopIpcHandlers(options.electron, containerManager, smartBridge);

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const preloadPath = path.join(currentDir, 'preload.js');
  const rendererPath = path.join(currentDir, 'renderer.html');

  const createMainWindow = (): ElectronBrowserWindow => {
    mainWindow = new options.electron.BrowserWindow({
      width: 1440,
      height: 900,
      title: 'Self Engine — Mission Control',
      backgroundColor: '#17191f',
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: true,
        sandbox: false,
      },
    });

    const dashboardIndex = path.resolve(currentDir, '..', '..', 'dashboard', 'dist', 'index.html');
    void mainWindow.loadFile(existsSync(dashboardIndex) ? dashboardIndex : rendererPath);
    mainWindow.on('closed', () => {
      mainWindow = null;
    });

    return mainWindow;
  };

  return { containerManager, smartBridge, createMainWindow };
}

async function bootstrap(): Promise<void> {
  const specifier = 'electron';
  const electron = (await import(/* @vite-ignore */ specifier)) as unknown as ElectronModule;
  const shell = createDesktopShell({
    electron,
    hubCallbackUrl: process.env.SELF_ENGINE_HUB_CALLBACK_URL,
  });

  await electron.app.whenReady();
  shell.createMainWindow();

  electron.app.on('activate', () => {
    shell.createMainWindow();
  });

  electron.app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      electron.app.quit();
    }
  });
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) &&
  process.versions.electron
) {
  void bootstrap();
}
