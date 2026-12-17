import {
  DecompositionPlanSchema,
  DeliverableSchema,
  type ContextBundle,
  type DecompositionPlan,
  type Deliverable,
  type OutputKind,
  type TaskRecord,
  type WorkerProfile
} from '@self-engine/protocol';

function getOutputInstructions(outputKind: OutputKind, allowedPaths: string[], deptOwnedPaths: string[]): string {
  switch (outputKind) {
    case 'decomposition_plan':
      return [
        'Output ONLY a valid JSON object matching this schema (you may wrap it in a ```json code block):',
        '{',
        '  "summary": "High-level summary of the plan",',
        '  "subtasks": [',
        '    {',
        '      "localId": "s1",',
        '      "title": "Short task title",',
        '      "target": "@role:engineer",',
        '      "minTier": "standard",',
        '      "outputKind": "git_patch",',
        '      "brief": "Detailed instructions",',
        `      "allowedPaths": ${JSON.stringify(deptOwnedPaths.length > 0 ? deptOwnedPaths : allowedPaths)},`,
        '      "dependsOn": [],',
        '      "files": []',
        '    }',
        '  ]',
        '}',
        'Rules:',
        '- Every subtask localId must be unique.',
        '- dependsOn must reference existing localIds with NO cycles.',
        `- Every subtask allowedPaths must stay strictly within departmentOwnedPaths: ${JSON.stringify(deptOwnedPaths)}.`
      ].join('\n');

    case 'git_patch':
      return [
        'Output a valid unified git diff (in a ```diff code block or raw diff) with standard headers:',
        'diff --git a/path/to/file b/path/to/file',
        '--- a/path/to/file',
        '+++ b/path/to/file',
        '@@ -line,count +line,count @@',
        'You may include a single-line "Summary: <description>" before the diff block.',
        `CRITICAL: Only modify paths matching allowedPaths: ${JSON.stringify(allowedPaths)}.`,
        'Do NOT include "..", absolute paths, or any path outside allowedPaths.'
      ].join('\n');

    case 'spec_doc':
      return [
        'Output a comprehensive technical specification in clean Markdown.',
        'Include sections for Overview, Architecture/Design, Interfaces/Contracts, Edge Cases, and Verification.'
      ].join('\n');

    case 'review':
      return [
        'Output a structured technical review in Markdown.',
        'Include Summary, Findings (ordered by severity), Risks, and an explicit Verdict (PASS or CHANGES_REQUESTED).'
      ].join('\n');

    case 'research_report':
      return [
        'Output a structured research report in Markdown.',
        'Include Executive Summary, Methodology/Evidence, Detailed Findings, and Actionable Recommendations.'
      ].join('\n');
  }
}

export function compilePrompt(task: TaskRecord, contextBundle: ContextBundle): string {
  const effectiveAllowedPaths =
    task.allowedPaths.length > 0
      ? task.allowedPaths
      : contextBundle.allowedPaths.length > 0
        ? contextBundle.allowedPaths
        : contextBundle.departmentOwnedPaths;

  const sections: string[] = [
    `# Self Engine Task: ${task.title}`,
    `- Task ID: ${task.id}`,
    `- Kind: ${task.kind}`,
    `- Department: ${task.department}`,
    `- Target: ${task.target}`,
    `- Output Kind: ${task.outputKind}`,
    `- Minimum Tier: ${task.minTier}`,
    '',
    '## Task Brief',
    task.brief,
    '',
    '## Zero-Trust Scope & Guardrails',
    `- Effective Allowed Paths: ${effectiveAllowedPaths.length > 0 ? effectiveAllowedPaths.join(', ') : '(none specified)'}`,
    `- Department Owned Paths: ${contextBundle.departmentOwnedPaths.length > 0 ? contextBundle.departmentOwnedPaths.join(', ') : '(none specified)'}`,
    '- You MUST rely exclusively on the scoped context below. Never reference or attempt to access external local files.'
  ];

  const brainEntries = Object.entries(contextBundle.brainDocs);
  sections.push('', '## Scoped Brain Docs');
  if (brainEntries.length === 0) {
    sections.push('(none)');
  } else {
    for (const [key, content] of brainEntries) {
      sections.push(`### Brain Doc: ${key}`, content, '');
    }
  }

  const fileEntries = Object.entries(contextBundle.files);
  sections.push('', '## Scoped Files');
  if (fileEntries.length === 0) {
    sections.push('(none)');
  } else {
    for (const [filePath, content] of fileEntries) {
      sections.push(`### File: ${filePath}`, '```', content, '```', '');
    }
  }

  sections.push(
    '',
    '## Output Instructions',
    getOutputInstructions(task.outputKind, effectiveAllowedPaths, contextBundle.departmentOwnedPaths)
  );

  return sections.join('\n');
}

function extractFencedBlocks(text: string): Array<{ lang: string; content: string }> {
  const blocks: Array<{ lang: string; content: string }> = [];
  const re = /^```([a-zA-Z0-9_-]*)[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    blocks.push({
      lang: (match[1] ?? '').trim().toLowerCase(),
      content: match[2].trim()
    });
  }
  return blocks;
}

function scanBalancedJsonObjects(text: string): string[] {
  const results: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start !== -1) {
        results.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return results;
}

function extractDecompositionPlan(text: string): DecompositionPlan {
  const trimmed = text.trim();
  let lastValidationError: Error | null = null;

  const tryParsePlan = (candidate: string): DecompositionPlan | null => {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(candidate);
    } catch {
      return null;
    }
    const result = DecompositionPlanSchema.safeParse(parsedJson);
    if (result.success) {
      return result.data;
    }
    lastValidationError = new Error(result.error.message);
    return null;
  };

  const direct = tryParsePlan(trimmed);
  if (direct) return direct;

  const blocks = extractFencedBlocks(text);
  for (const block of blocks) {
    if (block.lang === 'json' || block.lang === '' || block.lang === 'jsonc') {
      const plan = tryParsePlan(block.content);
      if (plan) return plan;
    }
  }

  for (const candidate of scanBalancedJsonObjects(trimmed)) {
    const plan = tryParsePlan(candidate);
    if (plan) return plan;
  }

  throw (
    lastValidationError ??
    new Error('Could not locate valid JSON object in decomposition_plan output.')
  );
}

function extractUnifiedDiff(text: string): { patch: string; summary: string | null } {
  let summary: string | null = null;
  const summaryMatch = /^summary:\s*(.+)$/im.exec(text);
  if (summaryMatch) {
    summary = summaryMatch[1].trim();
  }

  const blocks = extractFencedBlocks(text);
  for (const block of blocks) {
    if (block.lang === 'diff' || block.lang === 'patch' || block.lang === '') {
      if (
        block.content.includes('diff --git ') ||
        (block.content.includes('--- ') && block.content.includes('+++ '))
      ) {
        return { patch: block.content + '\n', summary };
      }
    }
  }

  // Raw diff extraction: start from first 'diff --git ' or '--- a/' or '--- '
  const lines = text.split(/\r?\n/);
  const startIdx = lines.findIndex(
    (l) => l.startsWith('diff --git ') || l.startsWith('--- a/') || /^---\s+\S+/.test(l)
  );
  if (startIdx !== -1) {
    const diffLines = lines.slice(startIdx);
    // Drop trailing fence if any stray ``` remains
    while (diffLines.length > 0 && diffLines[diffLines.length - 1].trim() === '```') {
      diffLines.pop();
    }
    const patch = diffLines.join('\n').trim();
    if (patch.includes('--- ') && patch.includes('+++ ')) {
      return { patch: patch + '\n', summary };
    }
  }

  throw new Error('Could not locate valid unified diff in git_patch output.');
}

function unwrapOuterMarkdownFence(text: string): string {
  const trimmed = text.trim();
  const singleFence = /^```(?:markdown|md|txt|text)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  if (singleFence) {
    return singleFence[1].trim();
  }
  return trimmed;
}

function deriveSummaryFromMarkdown(content: string, fallback: string): string {
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    const cleaned = line.replace(/^#+\s*/, '').trim();
    if (cleaned.length > 0) {
      return cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned;
    }
  }
  return fallback;
}

export function parseDeliverableFromText(
  rawText: string,
  task: TaskRecord,
  worker: Pick<WorkerProfile, 'id' | 'name'>
): Deliverable {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error(`Adapter produced empty output for task ${task.id}.`);
  }

  const createdAt = new Date().toISOString();

  if (task.outputKind === 'decomposition_plan') {
    const plan = extractDecompositionPlan(trimmed);
    return DeliverableSchema.parse({
      taskId: task.id,
      workerId: worker.id,
      workerName: worker.name,
      outputKind: task.outputKind,
      summary: plan.summary,
      plan,
      metadata: { subtaskCount: plan.subtasks.length },
      createdAt
    });
  }

  if (task.outputKind === 'git_patch') {
    const { patch, summary } = extractUnifiedDiff(trimmed);
    return DeliverableSchema.parse({
      taskId: task.id,
      workerId: worker.id,
      workerName: worker.name,
      outputKind: task.outputKind,
      summary: summary ?? `Patch for ${task.title}`,
      patch,
      metadata: {},
      createdAt
    });
  }

  const content = unwrapOuterMarkdownFence(trimmed);
  if (!content) {
    throw new Error(`Empty ${task.outputKind} content for task ${task.id}.`);
  }
  const summary = deriveSummaryFromMarkdown(content, `${task.outputKind} for ${task.title}`);
  return DeliverableSchema.parse({
    taskId: task.id,
    workerId: worker.id,
    workerName: worker.name,
    outputKind: task.outputKind,
    summary,
    content,
    metadata: {},
    createdAt
  });
}
