import type { DecompositionPlan } from './schemas.js';

export function normalizeRepoPath(p: string): string | null {
  if (!p || p.includes('\0')) return null;
  const replaced = p.replace(/\\/g, '/').trim();
  if (!replaced || replaced.startsWith('/') || /^[a-zA-Z]:/.test(replaced)) {
    return null;
  }
  const parts: string[] = [];
  for (const seg of replaced.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') return null;
    parts.push(seg);
  }
  if (parts.length === 0) return null;
  return parts.join('/');
}

function globToRegex(pattern: string): RegExp {
  const norm = pattern.replace(/\\/g, '/').replace(/^\/+/, '');
  let regexStr = '^';
  let i = 0;
  while (i < norm.length) {
    if (norm[i] === '*' && norm[i + 1] === '*') {
      if (norm[i + 2] === '/') {
        regexStr += '(?:.*/)?';
        i += 3;
      } else {
        regexStr += '.*';
        i += 2;
      }
    } else if (norm[i] === '*') {
      regexStr += '[^/]*';
      i += 1;
    } else if (norm[i] === '?') {
      regexStr += '[^/]';
      i += 1;
    } else {
      regexStr += norm[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr);
}

export function matchesGlob(filePath: string, pattern: string): boolean {
  const normPath = normalizeRepoPath(filePath);
  if (!normPath) return false;
  const cleanPattern = pattern.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!cleanPattern) return false;
  if (cleanPattern === '**' || cleanPattern === '*') {
    return cleanPattern === '**' ? true : !normPath.includes('/');
  }
  if (!cleanPattern.includes('*') && !cleanPattern.includes('?')) {
    return normPath === cleanPattern || normPath.startsWith(`${cleanPattern}/`);
  }
  return globToRegex(cleanPattern).test(normPath);
}

export function extractDiffPaths(unifiedDiff: string): string[] {
  const paths = new Set<string>();
  const lines = unifiedDiff.split(/\r?\n/);
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      if (m) {
        if (m[1] && m[1] !== '/dev/null') paths.add(m[1]);
        if (m[2] && m[2] !== '/dev/null') paths.add(m[2]);
      }
    } else if (line.startsWith('--- a/')) {
      const p = line.slice('--- a/'.length).trim();
      if (p && p !== '/dev/null') paths.add(p);
    } else if (line.startsWith('+++ b/')) {
      const p = line.slice('+++ b/'.length).trim();
      if (p && p !== '/dev/null') paths.add(p);
    }
  }
  return Array.from(paths);
}

export function validatePatchPaths(
  unifiedDiff: string,
  allowedPaths: string[]
): { ok: boolean; touchedPaths: string[]; violations: string[] } {
  const rawPaths = extractDiffPaths(unifiedDiff);
  const touchedPaths: string[] = [];
  const violations: string[] = [];

  for (const raw of rawPaths) {
    const norm = normalizeRepoPath(raw);
    if (!norm) {
      violations.push(raw);
      continue;
    }
    touchedPaths.push(norm);
    if (allowedPaths.length > 0 && !allowedPaths.some((pat) => matchesGlob(norm, pat))) {
      violations.push(norm);
    }
  }

  return {
    ok: violations.length === 0 && touchedPaths.length > 0,
    touchedPaths,
    violations
  };
}

export function isPathSubsetOf(subPattern: string, parentPatterns: string[]): boolean {
  if (parentPatterns.length === 0) return true;
  const cleanSub = subPattern.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleanSub || cleanSub.includes('..')) return false;
  // Probe a representative path derived from the subPattern against parentPatterns
  const probe = cleanSub
    .replace(/\*\*/g, 'dir/file')
    .replace(/\*/g, 'file')
    .replace(/\?/g, 'a');
  const normProbe = normalizeRepoPath(probe);
  if (!normProbe) return false;
  return parentPatterns.some((p) => matchesGlob(normProbe, p));
}

export function validateDecompositionPlan(
  plan: DecompositionPlan,
  departmentOwnedPaths: string[],
  maxSubtasks: number
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];

  if (!plan.subtasks || plan.subtasks.length === 0) {
    errors.push('Decomposition plan must contain at least 1 subtask.');
    return { ok: false, errors };
  }

  if (plan.subtasks.length > maxSubtasks) {
    errors.push(`Subtask count ${plan.subtasks.length} exceeds maxSubtasksPerMission (${maxSubtasks}).`);
  }

  const ids = new Set<string>();
  for (const st of plan.subtasks) {
    if (ids.has(st.localId)) {
      errors.push(`Duplicate subtask localId: ${st.localId}`);
    }
    ids.add(st.localId);

    if (departmentOwnedPaths.length > 0) {
      if (st.allowedPaths.length === 0) {
        errors.push(`Subtask ${st.localId} must declare allowedPaths within department ownership.`);
      } else {
        for (const p of st.allowedPaths) {
          if (!isPathSubsetOf(p, departmentOwnedPaths)) {
            errors.push(`Subtask ${st.localId} allowedPath "${p}" escapes department ownedPaths [${departmentOwnedPaths.join(', ')}].`);
          }
        }
      }
    }
  }

  // Validate DAG dependencies via Kahn's algorithm
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const st of plan.subtasks) {
    inDegree.set(st.localId, 0);
    adj.set(st.localId, []);
  }
  for (const st of plan.subtasks) {
    for (const dep of st.dependsOn) {
      if (!ids.has(dep)) {
        errors.push(`Subtask ${st.localId} depends on unknown localId "${dep}".`);
        continue;
      }
      if (dep === st.localId) {
        errors.push(`Subtask ${st.localId} cannot depend on itself.`);
        continue;
      }
      adj.get(dep)!.push(st.localId);
      inDegree.set(st.localId, (inDegree.get(st.localId) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  let visited = 0;
  while (queue.length > 0) {
    const curr = queue.shift()!;
    visited++;
    for (const next of adj.get(curr) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  if (visited !== plan.subtasks.length && errors.length === 0) {
    errors.push('Decomposition plan contains a dependency cycle.');
  } else if (visited !== plan.subtasks.length) {
    errors.push('Decomposition plan contains a dependency cycle.');
  }

  return { ok: errors.length === 0, errors };
}
