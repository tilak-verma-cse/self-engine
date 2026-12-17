import { describe, it, expect } from 'vitest';
import {
  parseMentions,
  parseTarget,
  normalizeRepoPath,
  matchesGlob,
  validatePatchPaths,
  validateDecompositionPlan,
  meetsMinTier,
  WorkflowPackIdSchema,
  WorkflowPackSchema,
  WORKFLOW_PACKS,
  getWorkflowPack
} from '../src/index.js';

describe('@self-engine/protocol', () => {
  it('parses @mentions and targets accurately', () => {
    const mentions = parseMentions('Hey @role:backend and @dept:qa plus @mgr:frontend and @worker-1');
    expect(mentions).toEqual(['@role:backend', '@dept:qa', '@mgr:frontend', '@worker-1']);
    expect(parseTarget('@role:backend')).toEqual({ kind: 'role', value: 'backend' });
    expect(parseTarget('@dept:qa')).toEqual({ kind: 'dept', value: 'qa' });
    expect(parseTarget('@mgr:frontend')).toEqual({ kind: 'manager', value: 'frontend' });
    expect(parseTarget('worker-1')).toEqual({ kind: 'worker', value: 'worker-1' });
  });

  it('rejects path traversal and matches globs', () => {
    expect(normalizeRepoPath('../etc/passwd')).toBeNull();
    expect(normalizeRepoPath('/abs/path.ts')).toBeNull();
    expect(normalizeRepoPath('src/api/routes.ts')).toBe('src/api/routes.ts');
    expect(matchesGlob('src/api/v1/users.ts', 'src/api/**')).toBe(true);
    expect(matchesGlob('src/ui/App.tsx', 'src/api/**')).toBe(false);
  });

  it('validates unified diff patches against allowedPaths', () => {
    const goodDiff = [
      'diff --git a/src/api/users.ts b/src/api/users.ts',
      '--- a/src/api/users.ts',
      '+++ b/src/api/users.ts',
      '@@ -1 +1 @@',
      '-export const a = 1;',
      '+export const a = 2;'
    ].join('\n');

    expect(validatePatchPaths(goodDiff, ['src/api/**'])).toEqual({
      ok: true,
      touchedPaths: ['src/api/users.ts'],
      violations: []
    });

    const escapeDiff = [
      'diff --git a/src/ui/secret.ts b/src/ui/secret.ts',
      '--- a/src/ui/secret.ts',
      '+++ b/src/ui/secret.ts',
      '@@ -1 +1 @@',
      '-x',
      '+y'
    ].join('\n');

    const res = validatePatchPaths(escapeDiff, ['src/api/**']);
    expect(res.ok).toBe(false);
    expect(res.violations).toEqual(['src/ui/secret.ts']);
  });

  it('validates decomposition plans for DAG cycles, path escapes, and subtask limits', () => {
    const valid = validateDecompositionPlan(
      {
        summary: 'Split backend API',
        subtasks: [
          {
            localId: 's1',
            title: 'Schema',
            target: '@role:engineer',
            minTier: 'standard',
            outputKind: 'git_patch',
            brief: 'Add schema',
            allowedPaths: ['src/api/schema.ts'],
            dependsOn: [],
            files: []
          },
          {
            localId: 's2',
            title: 'Routes',
            target: '@role:engineer',
            minTier: 'standard',
            outputKind: 'git_patch',
            brief: 'Add routes',
            allowedPaths: ['src/api/**'],
            dependsOn: ['s1'],
            files: []
          }
        ]
      },
      ['src/api/**'],
      10
    );
    expect(valid.ok).toBe(true);

    const cyclic = validateDecompositionPlan(
      {
        summary: 'Cyclic',
        subtasks: [
          {
            localId: 'a',
            title: 'A',
            target: '@role:engineer',
            minTier: 'light',
            outputKind: 'git_patch',
            brief: 'A',
            allowedPaths: ['src/api/**'],
            dependsOn: ['b'],
            files: []
          },
          {
            localId: 'b',
            title: 'B',
            target: '@role:engineer',
            minTier: 'light',
            outputKind: 'git_patch',
            brief: 'B',
            allowedPaths: ['src/api/**'],
            dependsOn: ['a'],
            files: []
          }
        ]
      },
      ['src/api/**'],
      10
    );
    expect(cyclic.ok).toBe(false);
    expect(cyclic.errors.some((e) => e.includes('cycle'))).toBe(true);

    const pathEscape = validateDecompositionPlan(
      {
        summary: 'Escape',
        subtasks: [
          {
            localId: 'a',
            title: 'A',
            target: '@role:engineer',
            minTier: 'light',
            outputKind: 'git_patch',
            brief: 'A',
            allowedPaths: ['src/ui/**'],
            dependsOn: [],
            files: []
          }
        ]
      },
      ['src/api/**'],
      10
    );
    expect(pathEscape.ok).toBe(false);
  });

  it('enforces capability tier ordering', () => {
    expect(meetsMinTier('frontier', 'standard')).toBe(true);
    expect(meetsMinTier('standard', 'standard')).toBe(true);
    expect(meetsMinTier('light', 'standard')).toBe(false);
  });

  it('defines and validates built-in workflow packs', () => {
    expect(WORKFLOW_PACKS.length).toBe(2);
    for (const pack of WORKFLOW_PACKS) {
      expect(WorkflowPackSchema.parse(pack)).toEqual(pack);
      expect(pack.departments.length).toBeGreaterThan(0);
      expect(Object.keys(pack.brainTemplates).length).toBeGreaterThan(0);
    }

    expect(WorkflowPackIdSchema.safeParse('software-company').success).toBe(true);
    expect(WorkflowPackIdSchema.safeParse('discovery-lab').success).toBe(true);
    expect(WorkflowPackIdSchema.safeParse('unknown-pack').success).toBe(false);

    const sw = getWorkflowPack('software-company');
    expect(sw.id).toBe('software-company');
    expect(sw.departments.some((d) => d.name === 'backend')).toBe(true);

    const lab = getWorkflowPack('discovery-lab');
    expect(lab.id).toBe('discovery-lab');
    expect(lab.departments.some((d) => d.name === 'research')).toBe(true);

    expect(() => getWorkflowPack('invalid' as never)).toThrow();
  });
});
