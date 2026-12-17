export interface ParsedTarget {
  kind: 'worker' | 'role' | 'dept' | 'manager';
  value: string;
}

const MENTION_RE = /@([a-zA-Z0-9_:-]+)/g;

export function parseMentions(text: string): string[] {
  const seen = new Set<string>();
  let match: RegExpExecArray | null;
  const re = new RegExp(MENTION_RE.source, 'g');
  while ((match = re.exec(text)) !== null) {
    seen.add(`@${match[1]}`);
  }
  return Array.from(seen);
}

export function parseTarget(target: string): ParsedTarget {
  const clean = target.trim().replace(/^@/, '');
  if (clean.startsWith('role:')) {
    return { kind: 'role', value: clean.slice('role:'.length) };
  }
  if (clean.startsWith('dept:')) {
    return { kind: 'dept', value: clean.slice('dept:'.length) };
  }
  if (clean.startsWith('mgr:')) {
    return { kind: 'manager', value: clean.slice('mgr:'.length) };
  }
  return { kind: 'worker', value: clean };
}
