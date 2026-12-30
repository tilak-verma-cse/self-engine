import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../src/App';
import { MissionControlTab } from '../src/components/MissionControlTab';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(currentDir, '../../..');
const dashboardDir = path.join(repoRoot, 'packages/dashboard');
const desktopDir = path.join(repoRoot, 'packages/desktop');

function collectSourceFiles(dir: string, extensions = new Set(['.ts', '.tsx', '.css', '.html'])): string[] {
  const results: string[] = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath, extensions));
    } else if (extensions.has(path.extname(entry.name).toLowerCase())) {
      results.push(fullPath);
    }
  }
  return results;
}

describe('Monochrome Obsidian Aesthetic & Electron Contract', () => {
  it('removes all Soft Clay tokens, classes, copy, and terracotta accent from dashboard and desktop sources', () => {
    const files = [
      ...collectSourceFiles(path.join(dashboardDir, 'src')),
      path.join(dashboardDir, 'index.html'),
      ...collectSourceFiles(path.join(desktopDir, 'src')),
    ].filter((f) => existsSync(f));

    const forbiddenPatterns: Array<{ label: string; regex: RegExp }> = [
      { label: '--clay-', regex: /--clay-/i },
      { label: '--shadow-clay', regex: /--shadow-clay/i },
      { label: 'mc-clay', regex: /mc-clay/i },
      { label: 'mc-logo-clay', regex: /mc-logo-clay/i },
      { label: 'Soft Clay', regex: /soft clay/i },
      { label: '#ff6b4a', regex: /#ff6b4a/i },
    ];

    const violations: string[] = [];
    for (const filePath of files) {
      const content = readFileSync(filePath, 'utf8');
      for (const { label, regex } of forbiddenPatterns) {
        if (regex.test(content)) {
          violations.push(`${path.relative(repoRoot, filePath)} matched ${label}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('defines Monochrome Obsidian tokens, 1px hairlines, indigo accent, edge-to-edge layout, and 6px dots in CSS', () => {
    const stylesCss = readFileSync(path.join(dashboardDir, 'src/styles.css'), 'utf8');
    const mcCss = readFileSync(path.join(dashboardDir, 'src/styles/mission-control.css'), 'utf8');
    const combinedLower = `${stylesCss}\n${mcCss}`.toLowerCase();

    expect(combinedLower).toContain('#0b0c0e');
    expect(combinedLower).toContain('#121317');
    expect(combinedLower).toContain('#181a20');
    expect(combinedLower).toMatch(/rgba\(\s*255\s*,\s*255\s*,\s*255\s*,\s*0\.08\s*\)/);
    expect(combinedLower).toContain('#6366f1');
    expect(combinedLower).toContain('#818cf8');

    // Edge-to-edge main content without outer frame padding
    expect(stylesCss).toMatch(/\.main-content\s*\{[^}]*padding:\s*0\b/s);

    // 6px semantic status dots
    expect(mcCss).toMatch(/\.mc-dot\s*\{[^}]*width:\s*6px;[^}]*height:\s*6px;/s);
  });

  it('configures Electron main window backgroundColor to #0B0C0E and Monochrome Obsidian fallback renderer', () => {
    const mainTs = readFileSync(path.join(desktopDir, 'src/main.ts'), 'utf8');
    const rendererHtml = readFileSync(path.join(desktopDir, 'src/renderer.html'), 'utf8');

    expect(mainTs).toMatch(/backgroundColor:\s*['"]#0B0C0E['"]/i);
    expect(mainTs).toContain('webviewTag: true');
    expect(mainTs).toContain('contextIsolation: true');

    const rendererLower = rendererHtml.toLowerCase();
    expect(rendererLower).toContain('#0b0c0e');
    expect(rendererLower).toContain('#121317');
    expect(rendererLower).toContain('#6366f1');
    expect(rendererLower).not.toContain('#3b82f6');
    expect(rendererLower).not.toContain('#0b0e14');
  });
});

describe('Monochrome Obsidian SSR Black-Box Acceptance Checks', () => {
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');

  afterEach(() => {
    if (originalWindowDescriptor) {
      Object.defineProperty(globalThis, 'window', originalWindowDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).window;
    }
  });

  function setMockWindow(value: Record<string, unknown> | undefined) {
    if (value === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value,
      });
    }
  }

  it('renders a calm first-try initial <App /> with collapsed panes, One Mind prompt, and hidden action pill', () => {
    setMockWindow(undefined);
    const html = renderToStaticMarkup(createElement(App));

    expect(html).toContain('Self Engine');
    expect(html).toMatch(/Give One Mind a goal/i);
    expect(html).not.toMatch(/soft clay/i);
    expect(html).not.toContain('mc-clay');
    expect(html).not.toContain('mc-logo-clay');

    // Secondary panes start collapsed on initial load
    expect(html).not.toContain('Available Pool');
    expect(html).not.toContain('mc-stage-grid');

    // Bottom Floating Glass Action Pill must not be visible when all clear
    expect(html).not.toContain('mc-action-pill--visible');
  });

  it('renders <MissionControlTab /> cleanly in browser mode when Right Stage is open without <webview> errors', () => {
    setMockWindow({});
    const props = {
      workers: [],
      tasks: [],
      messages: [],
      onNotify: () => undefined,
      leftSidebarOpen: false,
      rightStageOpen: true,
      commandPaletteOpen: false,
      onToggleLeftSidebar: () => undefined,
      onToggleRightStage: () => undefined,
      onOpenRightStage: () => undefined,
      onSetCommandPaletteOpen: () => undefined,
    } as Parameters<typeof MissionControlTab>[0];

    const html = renderToStaticMarkup(createElement(MissionControlTab, props));

    expect(html).toContain('Live Stage');
    expect(html).toContain('4/4 checks clear');
    expect(html).toContain('One Mind');
    expect(html).not.toContain('<webview');
  });

  it('renders <webview partition="persist:container-..."> in Right Stage when selfEngineDesktop is in window', () => {
    setMockWindow({ selfEngineDesktop: {} });

    const appHtml = renderToStaticMarkup(createElement(App));
    expect(appHtml).toContain('Self Engine');

    const props = {
      workers: [],
      tasks: [],
      messages: [],
      onNotify: () => undefined,
      leftSidebarOpen: false,
      rightStageOpen: true,
      commandPaletteOpen: false,
      onToggleLeftSidebar: () => undefined,
      onToggleRightStage: () => undefined,
      onOpenRightStage: () => undefined,
      onSetCommandPaletteOpen: () => undefined,
    } as Parameters<typeof MissionControlTab>[0];

    const stageHtml = renderToStaticMarkup(createElement(MissionControlTab, props));
    expect(stageHtml).toMatch(/<webview[^>]*partition="persist:container-/);
    expect(stageHtml).toMatch(/<webview[^>]*src="https:\/\//);
  });

  it('renders Left Sidebar Pool (+ Add seat + Mission history) and Command Palette cleanly when open', () => {
    setMockWindow(undefined);
    const leftHtml = renderToStaticMarkup(
      createElement(MissionControlTab, {
        workers: [],
        tasks: [],
        messages: [],
        onNotify: () => undefined,
        leftSidebarOpen: true,
        rightStageOpen: false,
        commandPaletteOpen: false,
        onToggleLeftSidebar: () => undefined,
        onToggleRightStage: () => undefined,
        onOpenRightStage: () => undefined,
        onSetCommandPaletteOpen: () => undefined,
      } as Parameters<typeof MissionControlTab>[0])
    );

    expect(leftHtml).toContain('Assigned');
    expect(leftHtml).toContain('Available Pool');
    expect(leftHtml).toContain('+ Add seat');
    expect(leftHtml).toMatch(/mission history/i);

    const cmdkHtml = renderToStaticMarkup(
      createElement(MissionControlTab, {
        workers: [],
        tasks: [],
        messages: [],
        onNotify: () => undefined,
        leftSidebarOpen: false,
        rightStageOpen: false,
        commandPaletteOpen: true,
        onToggleLeftSidebar: () => undefined,
        onToggleRightStage: () => undefined,
        onOpenRightStage: () => undefined,
        onSetCommandPaletteOpen: () => undefined,
      } as Parameters<typeof MissionControlTab>[0])
    );

    expect(cmdkHtml).toContain('mc-cmdk-dialog');
  });
});
