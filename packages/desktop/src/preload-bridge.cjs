'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const hubUrl = process.env.SELF_ENGINE_HUB_URL || 'http://127.0.0.1:4040';

const api = {
  hubUrl,
  listContainers: () => ipcRenderer.invoke('containers:list'),
  createContainer: (input) => ipcRenderer.invoke('containers:create', input),
  ensureContainer: (input) => ipcRenderer.invoke('containers:ensure', input),
  updateContainer: (id, patch) => ipcRenderer.invoke('containers:update', id, patch),
  removeContainer: (id) => ipcRenderer.invoke('containers:remove', id),
  clearCooldown: (id) => ipcRenderer.invoke('containers:clear-cooldown', id),
  releaseSeat: (id) => ipcRenderer.invoke('containers:release', id),
  openSeatLogin: (id) => ipcRenderer.invoke('containers:open-login', id),
  markSeatReady: (id) => ipcRenderer.invoke('containers:mark-ready', id),
  checkSeatStage: (id, snapshot) => ipcRenderer.invoke('containers:check-stage', id, snapshot),
  selectBestContainer: (criteria) => ipcRenderer.invoke('containers:select-best', criteria),
  stageTask: (request) => ipcRenderer.invoke('bridge:stage-task', request),
  startTask: (taskId) => ipcRenderer.invoke('bridge:start-task', taskId),
  resumeTask: (taskId) => ipcRenderer.invoke('bridge:resume-task', taskId),
  completeTask: (taskId, deliverable) => ipcRenderer.invoke('bridge:complete-task', taskId, deliverable),
  failTask: (taskId, errorMessage) => ipcRenderer.invoke('bridge:fail-task', taskId, errorMessage),
  listTasks: () => ipcRenderer.invoke('bridge:list-tasks'),
  listNeedsYou: () => ipcRenderer.invoke('bridge:list-needs-you'),
  resolveNeedsYou: (taskId, approved) => ipcRenderer.invoke('bridge:resolve-needs-you', taskId, approved),
  getBridgeStatus: () => ipcRenderer.invoke('bridge:status'),
  reportWebviewSnapshot: (containerId, snapshot) =>
    ipcRenderer.invoke('webview:snapshot', containerId, snapshot),
  copyText: (text) => ipcRenderer.invoke('clipboard:write-text', String(text ?? '')),
  onStagePrompt: (listener) => {
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on('webview:stage-prompt', handler);
    return () => ipcRenderer.removeListener('webview:stage-prompt', handler);
  },
  onSubmitPrompt: (listener) => {
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on('webview:submit-prompt', handler);
    return () => ipcRenderer.removeListener('webview:submit-prompt', handler);
  },
  onOpenSeatLogin: (listener) => {
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on('webview:open-login', handler);
    return () => ipcRenderer.removeListener('webview:open-login', handler);
  },
};

contextBridge.exposeInMainWorld('selfEngineDesktop', api);
