import {
  DecompositionPlanSchema,
  matchesGlob,
  meetsMinTier,
  normalizeRepoPath,
  parseTarget,
  validateDecompositionPlan,
  validatePatchPaths,
  type ContextBundle,
  type DecompositionPlan,
  type Deliverable,
  type Department,
  type GovernanceMode,
  type ProjectConfig,
  type TaskRecord,
  type TaskStatus,
  type WorkerProfile,
  type WorkerRole
} from '@self-engine/protocol';

export function matchesTarget(
  target: string,
  taskDepartment: string,
  worker: Pick<WorkerProfile, 'id' | 'name' | 'department' | 'roles'>
): boolean {
  const parsed = parseTarget(target);
  switch (parsed.kind) {
    case 'manager':
      return worker.department === parsed.value && worker.roles.includes('manager');
    case 'dept':
      return worker.department === parsed.value;
    case 'role':
      return (
        worker.roles.includes(parsed.value as WorkerRole) &&
        (taskDepartment === '*' || taskDepartment === worker.department)
      );
    case 'worker':
      return worker.id === parsed.value || worker.name === parsed.value;
  }
}

export function canWorkerClaimTask(
  worker: WorkerProfile,
  task: TaskRecord,
  isDependencyVerified: (depId: string) => boolean
): boolean {
  if (worker.status !== 'idle') return false;
  if (task.status !== 'queued') return false;
  if (!meetsMinTier(worker.tier, task.minTier)) return false;
  if (!matchesTarget(task.target, task.department, worker)) return false;
  return task.dependsOnTaskIds.every(isDependencyVerified);
}

export function initialTaskStatus(governanceMode: GovernanceMode): TaskStatus {
  return governanceMode === 'gatekeeper' ? 'pending_approval' : 'queued';
}

export function resolveEffectiveAllowedPaths(
  task: Pick<TaskRecord, 'allowedPaths'>,
  department: Pick<Department, 'ownedPaths'> | null
): string[] {
  if (task.allowedPaths.length > 0) {
    return task.allowedPaths;
  }
  return department?.ownedPaths ?? [];
}

export function buildSubtasksFromPlan(
  plan: DecompositionPlan,
  parentTask: TaskRecord,
  project: ProjectConfig,
  workerName: string,
  generateId: () => string,
  nowIso: string
): TaskRecord[] {
  const localToTaskId = new Map<string, string>();
  for (const st of plan.subtasks) {
    localToTaskId.set(st.localId, generateId());
  }

  const subtaskStatus: TaskStatus =
    project.governanceMode === 'autonomous' ? 'queued' : 'pending_approval';

  return plan.subtasks.map((st) => {
    const id = localToTaskId.get(st.localId)!;
    const dependsOnTaskIds = st.dependsOn
      .map((localDep) => localToTaskId.get(localDep))
      .filter((depId): depId is string => Boolean(depId));

    return {
      id,
      projectId: parentTask.projectId,
      kind: 'subtask',
      parentTaskId: parentTask.id,
      title: st.title,
      department: parentTask.department,
      target: st.target,
      minTier: st.minTier,
      outputKind: st.outputKind,
      brief: st.brief,
      brainKeys: [...parentTask.brainKeys],
      contextBundleRef: null,
      allowedPaths:
        st.allowedPaths.length > 0 ? [...st.allowedPaths] : [...parentTask.allowedPaths],
      dependsOnTaskIds,
      leaseTtlSec: parentTask.leaseTtlSec || project.defaultLeaseTtlSec,
      maxRetries: parentTask.maxRetries,
      status: subtaskStatus,
      assignedWorkerId: null,
      leaseExpiresAt: null,
      attemptCount: 0,
      deliverableRef: null,
      verificationNotes: null,
      createdBy: workerName,
      createdAt: nowIso,
      updatedAt: nowIso
    };
  });
}

export type DeliverableValidationOutcome =
  | { ok: true }
  | { ok: false; immediateQuarantine: boolean; reason: string };

function decodeGitCString(inner: string): string | null {
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== '\\') {
      const encoded = Buffer.from(ch, 'utf8');
      for (const b of encoded) bytes.push(b);
      continue;
    }
    i++;
    if (i >= inner.length) return null;
    const esc = inner[i];
    if (esc >= '0' && esc <= '7') {
      let oct = esc;
      for (let k = 0; k < 2 && i + 1 < inner.length; k++) {
        const next = inner[i + 1];
        if (next >= '0' && next <= '7') {
          oct += next;
          i++;
        } else {
          break;
        }
      }
      bytes.push(parseInt(oct, 8) & 0xff);
      continue;
    }
    const simpleEscapes: Record<string, number> = {
      '\\': 0x5c,
      '"': 0x22,
      n: 0x0a,
      r: 0x0d,
      t: 0x09,
      b: 0x08,
      f: 0x0c,
      a: 0x07,
      v: 0x0b
    };
    const mapped = simpleEscapes[esc];
    if (mapped !== undefined) {
      bytes.push(mapped);
    } else {
      const encoded = Buffer.from(esc, 'utf8');
      for (const b of encoded) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function unquoteGitToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"')) {
    if (!trimmed.endsWith('"') || trimmed.length < 2) return null;
    return decodeGitCString(trimmed.slice(1, -1));
  }
  if (trimmed.includes('"')) return null;
  return trimmed;
}

function stripDiffPrefix(p: string, prefix: 'a/' | 'b/'): string {
  if (p.startsWith(prefix)) return p.slice(prefix.length);
  return p;
}

function parseDiffGitTokens(rest: string): [string, string] | null {
  const s = rest.trim();
  if (!s) return null;

  const tokens: string[] = [];
  let i = 0;
  while (i < s.length && tokens.length < 2) {
    while (i < s.length && s[i] === ' ') i++;
    if (i >= s.length) break;
    if (s[i] === '"') {
      const start = i;
      i++;
      let closed = false;
      while (i < s.length) {
        if (s[i] === '\\') {
          i += 2;
          continue;
        }
        if (s[i] === '"') {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return null;
      tokens.push(s.slice(start, i));
    } else {
      const start = i;
      while (i < s.length && s[i] !== ' ') i++;
      tokens.push(s.slice(start, i));
    }
  }

  if (tokens.length === 2 && s.slice(i).trim() === '') {
    const t1 = unquoteGitToken(tokens[0]);
    const t2 = unquoteGitToken(tokens[1]);
    if (!t1 || !t2) return null;
    return [t1, t2];
  }

  // Fallback for unquoted `a/<path with spaces> b/<path with spaces>`
  const abMatch = /^a\/(.+?) b\/(.+)$/.exec(s);
  if (abMatch && abMatch[1] && abMatch[2]) {
    return [`a/${abMatch[1]}`, `b/${abMatch[2]}`];
  }

  return null;
}

function isForbiddenSensitivePath(normPath: string): boolean {
  return /(?:^|\/)\.env(?:\.|$)/i.test(normPath) || /(?:^|\/)\.git(?:\/|$)/i.test(normPath);
}

function validateGitPatchHardened(
  patch: string,
  allowedPaths: string[]
): { ok: boolean; touchedPaths: string[]; violations: string[] } {
  const lines = patch.split(/\r?\n/);
  const rawPaths: string[] = [];
  const violations = new Set<string>();
  const touchedPaths = new Set<string>();

  let hunkOldRem = 0;
  let hunkNewRem = 0;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      hunkOldRem = 0;
      hunkNewRem = 0;
      const pair = parseDiffGitTokens(line.slice('diff --git '.length));
      if (!pair) {
        violations.add(line);
        continue;
      }
      const p1 = stripDiffPrefix(pair[0], 'a/');
      const p2 = stripDiffPrefix(pair[1], 'b/');
      if (p1 !== '/dev/null') rawPaths.push(p1);
      if (p2 !== '/dev/null') rawPaths.push(p2);
      continue;
    }

    if (hunkOldRem > 0 || hunkNewRem > 0) {
      if (line.startsWith('-')) {
        hunkOldRem = Math.max(0, hunkOldRem - 1);
        continue;
      }
      if (line.startsWith('+')) {
        hunkNewRem = Math.max(0, hunkNewRem - 1);
        continue;
      }
      if (line.startsWith(' ') || line === '') {
        hunkOldRem = Math.max(0, hunkOldRem - 1);
        hunkNewRem = Math.max(0, hunkNewRem - 1);
        continue;
      }
      if (line.startsWith('\\')) {
        continue;
      }
      // Fall through if metadata header unexpectedly starts
      hunkOldRem = 0;
      hunkNewRem = 0;
    }

    const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunkMatch) {
      hunkOldRem = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      hunkNewRem = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      continue;
    }

    if (
      /^(?:new file mode|old mode|new mode|deleted file mode)\s+120000(?:\s|$)/.test(line) ||
      /^index\s+[0-9a-f]+\.\.[0-9a-f]+\s+120000(?:\s|$)/i.test(line)
    ) {
      violations.add('symlink_mode_120000');
      continue;
    }

    if (line.startsWith('--- ')) {
      const rest = line.slice('--- '.length);
      const tokenStr = rest.startsWith('"') ? rest : rest.split('\t')[0];
      const unquoted = unquoteGitToken(tokenStr);
      if (!unquoted) {
        violations.add(line);
        continue;
      }
      if (unquoted !== '/dev/null') {
        rawPaths.push(stripDiffPrefix(unquoted, 'a/'));
      }
      continue;
    }

    if (line.startsWith('+++ ')) {
      const rest = line.slice('+++ '.length);
      const tokenStr = rest.startsWith('"') ? rest : rest.split('\t')[0];
      const unquoted = unquoteGitToken(tokenStr);
      if (!unquoted) {
        violations.add(line);
        continue;
      }
      if (unquoted !== '/dev/null') {
        rawPaths.push(stripDiffPrefix(unquoted, 'b/'));
      }
      continue;
    }

    for (const prefix of ['rename from ', 'rename to ', 'copy from ', 'copy to '] as const) {
      if (line.startsWith(prefix)) {
        const unquoted = unquoteGitToken(line.slice(prefix.length));
        if (!unquoted) {
          violations.add(line);
        } else if (unquoted !== '/dev/null') {
          rawPaths.push(unquoted);
        }
        break;
      }
    }
  }

  for (const raw of rawPaths) {
    const norm = normalizeRepoPath(raw);
    if (!norm) {
      violations.add(raw);
      continue;
    }
    touchedPaths.add(norm);
    if (isForbiddenSensitivePath(norm)) {
      violations.add(norm);
      continue;
    }
    if (allowedPaths.length > 0 && !allowedPaths.some((pat) => matchesGlob(norm, pat))) {
      violations.add(norm);
    }
  }

  // Also cross-check with protocol's validatePatchPaths for any additional violations
  const protoCheck = validatePatchPaths(patch, allowedPaths);
  for (const v of protoCheck.violations) {
    violations.add(v);
  }
  for (const tp of protoCheck.touchedPaths) {
    if (isForbiddenSensitivePath(tp)) {
      violations.add(tp);
    }
  }

  const violationList = Array.from(violations);
  const touchedList = Array.from(touchedPaths);
  return {
    ok: violationList.length === 0 && touchedList.length > 0,
    touchedPaths: touchedList,
    violations: violationList
  };
}

export function validateDeliverable(
  task: TaskRecord,
  deliverable: Deliverable,
  department: Department | null,
  project: ProjectConfig
): DeliverableValidationOutcome {
  if (task.outputKind === 'decomposition_plan' || deliverable.plan !== undefined) {
    if (!deliverable.plan) {
      return {
        ok: false,
        immediateQuarantine: false,
        reason: 'Deliverable missing required decomposition plan.'
      };
    }
    const planCheck = validateDecompositionPlan(
      deliverable.plan,
      department?.ownedPaths ?? [],
      project.maxSubtasksPerMission
    );
    if (!planCheck.ok) {
      return {
        ok: false,
        immediateQuarantine: false,
        reason: planCheck.errors.join('; ')
      };
    }
  }

  if (task.outputKind === 'git_patch' || deliverable.patch !== undefined) {
    const effectiveAllowed = resolveEffectiveAllowedPaths(task, department);
    const patchCheck = validateGitPatchHardened(deliverable.patch ?? '', effectiveAllowed);
    if (!patchCheck.ok) {
      if (patchCheck.violations.length > 0) {
        return {
          ok: false,
          immediateQuarantine: true,
          reason: `Path guardrail violation: ${patchCheck.violations.join(', ')}`
        };
      }
      return {
        ok: false,
        immediateQuarantine: false,
        reason: 'Git patch touched no files or was empty.'
      };
    }
  }

  return { ok: true };
}

export function compileContextPrompt(task: TaskRecord, bundle: ContextBundle): string {
  const lines: string[] = [];
  lines.push(`# Self Engine Task: ${task.title}`);
  lines.push('');
  lines.push(`- Task ID: ${task.id}`);
  lines.push(`- Kind: ${task.kind}`);
  lines.push(`- Department: ${task.department}`);
  lines.push(`- Output Kind: ${task.outputKind}`);
  lines.push(
    `- Allowed Paths: ${
      bundle.allowedPaths.length > 0
        ? bundle.allowedPaths.join(', ')
        : bundle.departmentOwnedPaths.length > 0
          ? bundle.departmentOwnedPaths.join(', ')
          : '(any within department)'
    }`
  );
  lines.push('');
  lines.push('## Brief');
  lines.push(task.brief);
  lines.push('');

  const brainEntries = Object.entries(bundle.brainDocs);
  if (brainEntries.length > 0) {
    lines.push('## Shared Brain Docs');
    for (const [key, content] of brainEntries) {
      lines.push(`### ${key}`);
      lines.push(content);
      lines.push('');
    }
  }

  const fileEntries = Object.entries(bundle.files);
  if (fileEntries.length > 0) {
    lines.push('## Scoped Files');
    for (const [filePath, content] of fileEntries) {
      lines.push(`### File: ${filePath}`);
      lines.push('```');
      lines.push(content);
      lines.push('```');
      lines.push('');
    }
  }

  lines.push('## Output Requirements');
  switch (task.outputKind) {
    case 'decomposition_plan':
      lines.push(
        'Return ONLY a valid JSON object matching DecompositionPlan: { "summary": string, "subtasks": [{ "localId": string, "title": string, "target": string, "minTier": "light"|"standard"|"frontier", "outputKind": "git_patch"|"spec_doc"|"review"|"research_report", "brief": string, "allowedPaths": string[], "dependsOn": string[], "files": string[] }] }.'
      );
      break;
    case 'git_patch':
      lines.push(
        'Return ONLY a valid unified git diff (`diff --git a/... b/...`) modifying ONLY files within the Allowed Paths above.'
      );
      break;
    default:
      lines.push(`Return a clear Markdown ${task.outputKind} deliverable addressing the brief.`);
      break;
  }

  return lines.join('\n');
}

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const fenceMatch = /^```(?:[a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)\n```\s*$/.exec(trimmed);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

export function parseRawDeliverableText(
  task: TaskRecord,
  worker: WorkerProfile,
  rawText: string
): Deliverable {
  const trimmed = rawText.trim();
  const nowIso = new Date().toISOString();

  if (task.outputKind === 'decomposition_plan') {
    const unfenced = stripCodeFence(trimmed);
    let jsonCandidate = unfenced;
    if (!jsonCandidate.startsWith('{')) {
      const startIdx = unfenced.indexOf('{');
      const endIdx = unfenced.lastIndexOf('}');
      if (startIdx !== -1 && endIdx > startIdx) {
        jsonCandidate = unfenced.slice(startIdx, endIdx + 1);
      }
    }
    const plan = DecompositionPlanSchema.parse(JSON.parse(jsonCandidate));
    return {
      taskId: task.id,
      workerId: worker.id,
      workerName: worker.name,
      outputKind: 'decomposition_plan',
      summary: plan.summary || `Decomposition plan for ${task.title}`,
      plan,
      metadata: { source: 'raw-text' },
      createdAt: nowIso
    };
  }

  if (task.outputKind === 'git_patch') {
    const unfenced = stripCodeFence(trimmed);
    const diffIdx = unfenced.indexOf('diff --git ');
    const patch = diffIdx >= 0 ? unfenced.slice(diffIdx) : unfenced;
    return {
      taskId: task.id,
      workerId: worker.id,
      workerName: worker.name,
      outputKind: 'git_patch',
      summary: `Patch for ${task.title}`,
      patch,
      metadata: { source: 'raw-text' },
      createdAt: nowIso
    };
  }

  const firstLine = trimmed.split('\n').find((l) => l.trim().length > 0)?.trim() ?? '';
  return {
    taskId: task.id,
    workerId: worker.id,
    workerName: worker.name,
    outputKind: task.outputKind,
    summary: firstLine.replace(/^#+\s*/, '').slice(0, 140) || `Deliverable for ${task.title}`,
    content: trimmed,
    metadata: { source: 'raw-text' },
    createdAt: nowIso
  };
}
