import type { ContainerProfile } from './container-manager.js';
import type { DesktopBridgeApi } from './preload.js';
import type { BridgeStatusSummary } from './smart-bridge.js';

interface DesktopWindow extends Window {
  selfEngineDesktop?: DesktopBridgeApi;
}

const getBridge = (): DesktopBridgeApi | undefined =>
  (window as DesktopWindow).selfEngineDesktop;

let containers: ContainerProfile[] = [];
let activeContainerId: string | null = null;
let currentBridgeStatus: BridgeStatusSummary = {
  activeTaskId: null,
  state: 'idle',
  containerId: null,
  message: 'Smart Bridge idle',
};

function renderContainerList(): void {
  const listEl = document.getElementById('container-list');
  if (!listEl) return;
  listEl.innerHTML = '';

  for (const container of containers) {
    const button = document.createElement('button');
    button.className = `container-item${container.id === activeContainerId ? ' active' : ''}`;
    button.type = 'button';

    const header = document.createElement('div');
    header.className = 'row';

    const name = document.createElement('strong');
    name.textContent = container.label;

    const dot = document.createElement('span');
    dot.className = `dot ${container.status}`;
    dot.title = container.status;

    header.append(name, dot);

    const meta = document.createElement('div');
    meta.className = 'meta';
    const tierInfo = container.detectedModel || container.detectedTier || container.provider;
    meta.textContent = `${tierInfo} · ${container.status}`;

    const tagsEl = document.createElement('div');
    tagsEl.className = 'tags';
    for (const tag of container.capabilities.slice(0, 4)) {
      const chip = document.createElement('span');
      chip.className = 'tag';
      chip.textContent = tag;
      tagsEl.append(chip);
    }

    button.append(header, meta, tagsEl);
    button.addEventListener('click', () => selectContainer(container.id));
    listEl.append(button);
  }
}

function renderActiveWebview(container: ContainerProfile): void {
  const host = document.getElementById('webview-host');
  if (!host) return;
  host.innerHTML = '';

  const webview = document.createElement('webview');
  webview.setAttribute('id', `wv-${container.id}`);
  webview.setAttribute('partition', container.partition);
  webview.setAttribute('src', container.url);
  host.append(webview);
}

function renderCapabilityCard(container: ContainerProfile): void {
  const labelInput = document.getElementById('card-label') as HTMLInputElement | null;
  const partitionInput = document.getElementById('card-partition') as HTMLInputElement | null;
  const tierInput = document.getElementById('card-tier') as HTMLInputElement | null;
  const tagsInput = document.getElementById('card-tags') as HTMLTextAreaElement | null;

  if (labelInput) labelInput.value = container.label;
  if (partitionInput) partitionInput.value = container.partition;
  if (tierInput) {
    tierInput.value = [container.detectedModel, container.detectedTier]
      .filter(Boolean)
      .join(' / ');
  }
  if (tagsInput) tagsInput.value = container.capabilities.join(', ');
}

function renderBridgeBanner(): void {
  const banner = document.getElementById('bridge-banner');
  const text = document.getElementById('bridge-status-text');
  const resumeBtn = document.getElementById('bridge-resume-btn') as HTMLButtonElement | null;

  if (banner) {
    banner.className = currentBridgeStatus.state;
  }
  if (text) {
    text.textContent = currentBridgeStatus.message;
  }
  if (resumeBtn) {
    resumeBtn.hidden = currentBridgeStatus.state !== 'needs_user_action';
  }
}

function selectContainer(id: string): void {
  const found = containers.find((c) => c.id === id);
  if (!found) return;
  activeContainerId = found.id;
  renderContainerList();
  renderActiveWebview(found);
  renderCapabilityCard(found);
}

async function refreshState(): Promise<void> {
  const bridge = getBridge();
  if (!bridge) return;

  containers = await bridge.listContainers();
  currentBridgeStatus = await bridge.getBridgeStatus();
  renderBridgeBanner();

  if (!activeContainerId && containers.length > 0) {
    selectContainer(containers[0].id);
  } else {
    renderContainerList();
    const active = containers.find((c) => c.id === activeContainerId);
    if (active) renderCapabilityCard(active);
  }
}

function wireEvents(): void {
  const saveBtn = document.getElementById('save-card-btn');
  saveBtn?.addEventListener('click', () => {
    void (async () => {
      const bridge = getBridge();
      if (!bridge || !activeContainerId) return;
      const labelInput = document.getElementById('card-label') as HTMLInputElement | null;
      const tierInput = document.getElementById('card-tier') as HTMLInputElement | null;
      const tagsInput = document.getElementById('card-tags') as HTMLTextAreaElement | null;

      const capabilities = (tagsInput?.value ?? '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);

      await bridge.updateContainer(activeContainerId, {
        label: labelInput?.value.trim() || undefined,
        detectedTier: tierInput?.value.trim() || undefined,
        capabilities,
      });
      await refreshState();
    })();
  });

  const clearBtn = document.getElementById('clear-cooldown-btn');
  clearBtn?.addEventListener('click', () => {
    void (async () => {
      const bridge = getBridge();
      if (!bridge || !activeContainerId) return;
      await bridge.clearCooldown(activeContainerId);
      await refreshState();
    })();
  });

  const resumeBtn = document.getElementById('bridge-resume-btn');
  resumeBtn?.addEventListener('click', () => {
    void (async () => {
      const bridge = getBridge();
      if (!bridge || !currentBridgeStatus.activeTaskId) return;
      await bridge.resumeTask(currentBridgeStatus.activeTaskId);
      await refreshState();
    })();
  });
}

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => {
    wireEvents();
    void refreshState();
  });
}
