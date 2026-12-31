/**
 * Minimal structural typings for the subset of Electron APIs used by
 * @self-engine/desktop so TypeScript compilation succeeds in offline
 * environments where the optional `electron` package is not installed.
 */

export interface ElectronSession {
  setPermissionRequestHandler?: (
    handler: (
      webContents: unknown,
      permission: string,
      callback: (permissionGranted: boolean) => void
    ) => void
  ) => void;
  setUserAgent?: (userAgent: string) => void;
  cookies?: {
    flushStore: () => Promise<void>;
  };
}

export interface ElectronBrowserWindowOptions {
  width?: number;
  height?: number;
  title?: string;
  backgroundColor?: string;
  webPreferences?: {
    preload?: string;
    contextIsolation?: boolean;
    nodeIntegration?: boolean;
    webviewTag?: boolean;
    sandbox?: boolean;
    partition?: string;
  };
}

export interface ElectronBrowserWindow {
  loadFile: (filePath: string) => Promise<void> | void;
  loadURL?: (url: string) => Promise<void> | void;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
  webContents: {
    send: (channel: string, ...args: unknown[]) => void;
    openDevTools?: () => void;
    on?: (event: string, listener: (...args: unknown[]) => void) => void;
    setWindowOpenHandler?: (handler: (details: { url: string }) => { action: 'deny' | 'allow' }) => void;
  };
}

export interface ElectronIpcMain {
  handle: (
    channel: string,
    listener: (event: unknown, ...args: unknown[]) => unknown | Promise<unknown>
  ) => void;
  removeHandler?: (channel: string) => void;
}

export interface ElectronIpcRenderer {
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
  on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => void;
  removeListener?: (
    channel: string,
    listener: (event: unknown, ...args: unknown[]) => void
  ) => void;
}

export interface ElectronContextBridge {
  exposeInMainWorld: (apiKey: string, api: Record<string, unknown>) => void;
}

export interface ElectronApp {
  whenReady: () => Promise<void>;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
  quit: () => void;
}

export interface ElectronSessionModule {
  fromPartition: (partition: string, options?: { cache?: boolean }) => ElectronSession;
}

export interface ElectronClipboard {
  writeText: (text: string) => void;
}

export interface ElectronModule {
  app: ElectronApp;
  BrowserWindow: new (options: ElectronBrowserWindowOptions) => ElectronBrowserWindow;
  ipcMain: ElectronIpcMain;
  session: ElectronSessionModule;
  clipboard?: ElectronClipboard;
}
