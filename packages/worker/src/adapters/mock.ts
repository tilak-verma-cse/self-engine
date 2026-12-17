import type { CapabilityTier, SubtaskDraft } from '@self-engine/protocol';
import type { AdapterContext, WorkerAdapter } from './types.js';

export interface MockAdapterOptions {
  delayMs?: number;
  subtasksPerPlan?: number;
  subtaskMinTier?: CapabilityTier;
  subtaskTarget?: string;
  chainDependencies?: boolean;
  roguePaths?: string[];
  onBeforeGenerate?: (prompt: string, ctx: AdapterContext) => Promise<void> | void;
  customGenerate?: (prompt: string, ctx: AdapterContext) => Promise<string> | string;
}

function concretePathFromPattern(pattern: string, taskId: string): string {
  const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const cleaned = pattern.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!cleaned || cleaned === '**' || cleaned === '*') {
    return `generated_${safeId}.ts`;
  }
  if (cleaned.endsWith('/**')) {
    const base = cleaned.slice(0, -3);
    return `${base}/task_${safeId}.ts`;
  }
  if (cleaned.endsWith('/*')) {
    const base = cleaned.slice(0, -2);
    return `${base}/task_${safeId}.ts`;
  }
  if (!cleaned.includes('*') && !cleaned.includes('?')) {
    return cleaned.includes('.') ? cleaned : `${cleaned}/task_${safeId}.ts`;
  }
  const replaced = cleaned
    .replace(/\*\*/g, 'mod')
    .replace(/\*/g, `task_${safeId}`)
    .replace(/\?/g, 'a');
  return replaced.includes('.') ? replaced : `${replaced}.ts`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('MockAdapter aborted'));
      return;
    }
    const timer = setTimeout(() => {
      if (abortListener && signal) {
        signal.removeEventListener('abort', abortListener);
      }
      resolve();
    }, ms);

    let abortListener: (() => void) | undefined;
    if (signal) {
      abortListener = () => {
        clearTimeout(timer);
        reject(new Error('MockAdapter aborted'));
      };
      signal.addEventListener('abort', abortListener, { once: true });
    }
  });
}

export class MockAdapter implements WorkerAdapter {
  readonly name = 'mock';
  private readonly options: MockAdapterOptions;

  constructor(options: MockAdapterOptions = {}) {
    this.options = options;
  }

  async generate(prompt: string, ctx: AdapterContext): Promise<string> {
    if (this.options.delayMs && this.options.delayMs > 0) {
      await sleep(this.options.delayMs, ctx.signal);
    }

    if (this.options.onBeforeGenerate) {
      await this.options.onBeforeGenerate(prompt, ctx);
    }

    if (ctx.signal?.aborted) {
      throw new Error('MockAdapter aborted');
    }

    if (this.options.customGenerate) {
      return await this.options.customGenerate(prompt, ctx);
    }

    const { task, bundle } = ctx;
    const ownedPaths =
      bundle.departmentOwnedPaths.length > 0
        ? bundle.departmentOwnedPaths
        : task.allowedPaths.length > 0
          ? task.allowedPaths
          : ['src/**'];

    switch (task.outputKind) {
      case 'decomposition_plan': {
        const count = this.options.subtasksPerPlan ?? 2;
        const minTier = this.options.subtaskMinTier ?? 'light';
        const target = this.options.subtaskTarget ?? '@role:engineer';
        const subtasks: SubtaskDraft[] = [];

        for (let i = 0; i < count; i++) {
          const localId = `s${i + 1}`;
          const dependsOn =
            this.options.chainDependencies && i > 0
              ? [`s${i}`]
              : !this.options.chainDependencies && i === 1 && count >= 2
                ? ['s1']
                : [];
          subtasks.push({
            localId,
            title: `${task.title} — Subtask ${i + 1}`,
            target,
            minTier,
            outputKind: 'git_patch',
            brief: `Implement subtask ${i + 1} for ${task.title}`,
            allowedPaths: ownedPaths,
            dependsOn,
            files: []
          });
        }

        return JSON.stringify(
          {
            summary: `Decomposed "${task.title}" into ${subtasks.length} subtasks`,
            subtasks
          },
          null,
          2
        );
      }

      case 'git_patch': {
        const targetPath =
          this.options.roguePaths && this.options.roguePaths.length > 0
            ? this.options.roguePaths[0]
            : concretePathFromPattern(
                task.allowedPaths[0] ?? ownedPaths[0] ?? 'src/**',
                task.id
              );
        const safeVar = task.id.replace(/[^a-zA-Z0-9_]/g, '_');
        return [
          `Summary: Implement ${task.title}`,
          '```diff',
          `diff --git a/${targetPath} b/${targetPath}`,
          `--- a/${targetPath}`,
          `+++ b/${targetPath}`,
          '@@ -0,0 +1,2 @@',
          `+// Generated for task ${task.id}`,
          `+export const task_${safeVar} = '${task.department}';`,
          '```'
        ].join('\n');
      }

      case 'spec_doc':
        return [
          `# Specification: ${task.title}`,
          '',
          `## Overview`,
          task.brief,
          '',
          `## Scope`,
          `Department: ${task.department}`,
          `Allowed Paths: ${ownedPaths.join(', ')}`
        ].join('\n');

      case 'review':
        return [
          `# Review: ${task.title}`,
          '',
          '## Findings',
          '- No critical defects observed within scoped context.',
          '',
          '## Verdict',
          'PASS'
        ].join('\n');

      case 'research_report':
        return [
          `# Research Report: ${task.title}`,
          '',
          '## Executive Summary',
          `Completed scoped research for ${task.title}.`,
          '',
          '## Recommendations',
          '- Proceed with implementation within department boundaries.'
        ].join('\n');
    }
  }
}
