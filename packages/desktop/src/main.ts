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
  private readonly snapshots = new Map<string, PageSnapshot>();

  constructor(getWindow: () => ElectronBrowserWindow | null) {
    this.getWindow = getWindow;
  }

  setSnapshot(containerId: string, snapshot: PageSnapshot): void {
    this.snapshots.set(containerId, { ...snapshot });
  }

  deleteSnapshot(containerId: string): void {
    this.snapshots.delete(containerId);
  }

  getSnapshot(containerId: string): PageSnapshot | undefined {
    const snap = this.snapshots.get(containerId);
    return snap ? { ...snap } : undefined;
  }

  async stagePrompt(containerId: string, prompt: string): Promise<void> {
    this.getWindow()?.webContents.send('webview:stage-prompt', { containerId, prompt });
  }

  async inspectPage(containerId: string): Promise<PageSnapshot> {
    const snap = this.snapshots.get(containerId);
    return snap ? { ...snap } : {};
  }

  async submitPrompt(containerId: string): Promise<void> {
    this.getWindow()?.webContents.send('webview:submit-prompt', { containerId });
  }
}

export interface RegisterDesktopIpcOptions {
  adapter?: RendererWebviewAdapter;
  getWindow?: () => ElectronBrowserWindow | null;
}

export function registerDesktopIpcHandlers(
  electron: ElectronModule,
  containerManager: ContainerManager,
  smartBridge: SmartBridge,
  options: RegisterDesktopIpcOptions = {}
): void {
  const { ipcMain, session } = electron;

  const ensurePartition = (partition: string): void => {
    const sess = session.fromPartition(partition, { cache: true });
    sess.setPermissionRequestHandler?.((_wc, permission, callback) => {
      const allowed = new Set(['clipboard-sanitized-write', 'notifications']);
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
    const cid = String(id);
    options.adapter?.deleteSnapshot(cid);
    return containerManager.removeContainer(cid);
  });

  ipcMain.handle('containers:clear-cooldown', (_event, id) => {
    return containerManager.clearCooldown(String(id));
  });

  ipcMain.handle('containers:select-best', (_event, criteria) => {
    return containerManager.selectBestContainer((criteria ?? {}) as ContainerTaskCriteria);
  });

  ipcMain.handle('containers:ensure', (_event, input) => {
    const ensured = containerManager.ensureContainer(input as CreateContainerInput);
    ensurePartition(ensured.partition);
    return ensured;
  });

  ipcMain.handle('containers:release', (_event, id) => {
    return containerManager.releaseContainer(String(id));
  });

  ipcMain.handle('containers:open-login', (_event, id) => {
    const cid = String(id);
    const container = containerManager.getContainer(cid);
    if (!container) {
      throw new Error(`Container "${cid}" not found.`);
    }
    ensurePartition(container.partition);
    options.getWindow?.()?.webContents.send('webview:open-login', {
      containerId: cid,
      partition: container.partition,
      url: container.url,
    });
    return { ok: true, container };
  });

  ipcMain.handle('containers:mark-ready', (_event, id) => {
    return containerManager.recordSuccess(String(id));
  });

  ipcMain.handle('containers:check-stage', async (_event, id, snapshot) => {
    const cid = String(id);
    const snap = snapshot as PageSnapshot | undefined;
    if (snap) {
      options.adapter?.setSnapshot(cid, snap);
      smartBridge.setPageSnapshot(cid, snap);
      if (containerManager.getContainer(cid)) {
        containerManager.autoDetectModel(cid, snap);
      }
    }
    const checks = await smartBridge.evaluateStageChecks(cid);
    const existing = containerManager.getContainer(cid);
    if (existing) {
      if (!checks.readyClear) {
        if (checks.reason === 'login_required') {
          containerManager.setStatus(cid, 'needs_login', checks.message ?? undefined);
        } else if (existing.status !== 'cooldown' && existing.status !== 'error') {
          containerManager.setStatus(cid, existing.status, checks.message ?? undefined);
        }
      } else if (existing.status === 'needs_login' || existing.status === 'error') {
        containerManager.setStatus(cid, 'ready');
      }
    }
    return checks;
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
  ipcMain.handle('bridge:list-needs-you', () => smartBridge.listPendingUserActions());
  ipcMain.handle('bridge:resolve-needs-you', (_event, taskId, approved) => {
    return approved
      ? smartBridge.resumeTask(String(taskId))
      : smartBridge.failTask(String(taskId), 'Dismissed by user');
  });

  ipcMain.handle('webview:snapshot', (_event, containerId, snapshot) => {
    const cid = String(containerId);
    const snap = (snapshot ?? {}) as PageSnapshot;
    options.adapter?.setSnapshot(cid, snap);
    smartBridge.setPageSnapshot(cid, snap);
    if (containerManager.getContainer(cid)) {
      return containerManager.autoDetectModel(cid, snap);
    }
    return null;
  });

  const MAX_CLIPBOARD_BYTES = 64 * 1024;
  ipcMain.handle('clipboard:write-text', (_event, text) => {
    const value = String(text ?? '');
    if (Buffer.byteLength(value, 'utf8') > MAX_CLIPBOARD_BYTES) {
      return { ok: false };
    }
    if (electron.clipboard?.writeText) {
      electron.clipboard.writeText(value);
      return { ok: true };
    }
    return { ok: false };
  });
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

  registerDesktopIpcHandlers(options.electron, containerManager, smartBridge, {
    adapter: adapter instanceof RendererWebviewAdapter ? adapter : undefined,
    getWindow: () => mainWindow,
  });

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const cjsPreloadPath = path.join(currentDir, 'preload-bridge.cjs');
  const preloadPath = existsSync(cjsPreloadPath)
    ? cjsPreloadPath
    : path.join(currentDir, 'preload.js');
  const rendererPath = path.join(currentDir, 'renderer.html');

  const createMainWindow = (): ElectronBrowserWindow => {
    mainWindow = new options.electron.BrowserWindow({
      width: 1440,
      height: 900,
      title: 'Self Engine — Mission Control',
      backgroundColor: '#0B0C0E',
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: true,
        sandbox: false,
      },
    });

    // Harden embedded <webview> tags against preload injection, nodeIntegration, and unsafe schemes.
    mainWindow.webContents.on?.('will-attach-webview', (event, webPreferences, params) => {
      const ev = event as { preventDefault?: () => void };
      const prefs = (webPreferences ?? {}) as Record<string, unknown>;
      const webviewParams = (params ?? {}) as Record<string, unknown>;

      delete prefs.preload;
      delete prefs.preloadURL;
      prefs.nodeIntegration = false;
      prefs.contextIsolation = true;
      prefs.sandbox = true;

      const src = typeof webviewParams.src === 'string' ? webviewParams.src.trim() : '';
      if (src && src !== 'about:blank') {
        try {
          const parsed = new URL(src);
          if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            ev.preventDefault?.();
            return;
          }
        } catch {
          ev.preventDefault?.();
          return;
        }
      }

      const isValidWebviewPartition = (value: unknown): boolean => {
        if (typeof value !== 'string' || !value) return true;
        if (!/^persist:container-[a-zA-Z0-9._-]+$/.test(value)) return false;
        const suffix = value.slice('persist:container-'.length);
        return suffix !== '.' && suffix !== '..' && !suffix.includes('..');
      };
      if (!isValidWebviewPartition(prefs.partition) || !isValidWebviewPartition(webviewParams.partition)) {
        ev.preventDefault?.();
        return;
      }
    });

    // Prevent the privileged dashboard window from opening popups or navigating away to external origins.
    const dashboardIndex = path.resolve(currentDir, '..', '..', 'dashboard', 'dist', 'index.html');
    const allowedFilePaths = new Set([
      path.resolve(dashboardIndex),
      path.resolve(rendererPath),
    ]);
    mainWindow.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    mainWindow.webContents.on?.('will-navigate', (event, targetUrl) => {
      const urlStr = String(targetUrl ?? '');
      try {
        const parsed = new URL(urlStr);
        if (parsed.protocol === 'file:') {
          const targetPath = path.resolve(fileURLToPath(parsed));
          if (allowedFilePaths.has(targetPath)) return;
        } else if (options.hubCallbackUrl && parsed.origin === new URL(options.hubCallbackUrl).origin) {
          return;
        }
      } catch {
        // fall through to preventDefault
      }
      (event as { preventDefault?: () => void }).preventDefault?.();
    });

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
  await electron.app.whenReady();

  const shell = createDesktopShell({
    electron,
    hubCallbackUrl: process.env.SELF_ENGINE_HUB_CALLBACK_URL,
  });

  let activeWindow: ElectronBrowserWindow | null = shell.createMainWindow();
  activeWindow.on('closed', () => {
    activeWindow = null;
  });

  electron.app.on('activate', () => {
    if (!activeWindow) {
      activeWindow = shell.createMainWindow();
      activeWindow.on('closed', () => {
        activeWindow = null;
      });
    }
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
