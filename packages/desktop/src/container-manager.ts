export type ContainerProvider =
  | 'gemini'
  | 'chatgpt'
  | 'claude'
  | 'perplexity'
  | 'notebooklm'
  | 'grok';

export type ContainerStatus =
  | 'ready'
  | 'busy'
  | 'cooldown'
  | 'needs_login'
  | 'error';

export interface ProviderDefault {
  provider: ContainerProvider;
  label: string;
  url: string;
  defaultCapabilities: string[];
  baseTierRank: number;
}

export const PROVIDER_DEFAULTS: Record<ContainerProvider, ProviderDefault> = {
  gemini: {
    provider: 'gemini',
    label: 'Gemini',
    url: 'https://gemini.google.com',
    defaultCapabilities: ['Reasoning', 'Long Context', 'Deep Research', 'Multimodal'],
    baseTierRank: 85,
  },
  chatgpt: {
    provider: 'chatgpt',
    label: 'ChatGPT',
    url: 'https://chatgpt.com',
    defaultCapabilities: ['Reasoning', 'Best for Code', 'Generalist'],
    baseTierRank: 85,
  },
  claude: {
    provider: 'claude',
    label: 'Claude',
    url: 'https://claude.ai',
    defaultCapabilities: ['Best for Code', 'Reasoning', 'Long Context', 'Writing'],
    baseTierRank: 90,
  },
  perplexity: {
    provider: 'perplexity',
    label: 'Perplexity',
    url: 'https://www.perplexity.ai',
    defaultCapabilities: ['Deep Research', 'Web Search', 'Citations'],
    baseTierRank: 80,
  },
  notebooklm: {
    provider: 'notebooklm',
    label: 'NotebookLM',
    url: 'https://notebooklm.google.com',
    defaultCapabilities: ['Deep Research', 'Long Context', 'Source Grounded'],
    baseTierRank: 78,
  },
  grok: {
    provider: 'grok',
    label: 'Grok',
    url: 'https://grok.com',
    defaultCapabilities: ['Real-Time', 'Reasoning', 'Deep Research'],
    baseTierRank: 82,
  },
};

export const ALL_PROVIDERS: ContainerProvider[] = [
  'gemini',
  'chatgpt',
  'claude',
  'perplexity',
  'notebooklm',
  'grok',
];

export interface ContainerProfile {
  id: string;
  label: string;
  provider: ContainerProvider;
  partition: string;
  url: string;
  detectedTier?: string;
  detectedModel?: string;
  capabilities: string[];
  status: ContainerStatus;
  tierRank: number;
  failureCount: number;
  cooldownUntil: number | null;
  lastUsedAt: number | null;
  lastError?: string;
}

export interface CreateContainerInput {
  id: string;
  provider: ContainerProvider;
  label?: string;
  url?: string;
  detectedTier?: string;
  detectedModel?: string;
  capabilities?: string[];
  status?: ContainerStatus;
  tierRank?: number;
}

export interface UpdateContainerPatch {
  label?: string;
  url?: string;
  detectedTier?: string;
  detectedModel?: string;
  capabilities?: string[];
  status?: ContainerStatus;
  tierRank?: number;
}

export interface AutoDetectHint {
  url?: string;
  title?: string;
  bodyText?: string;
}

export interface ContainerTaskCriteria {
  requiredCapabilities?: string[];
  preferredCapabilities?: string[];
  preferredProvider?: ContainerProvider;
  excludeIds?: string[];
  minTierRank?: number;
}

export interface RecordFailureOptions {
  cooldownMs?: number;
  markNeedsLogin?: boolean;
}

export interface ContainerManagerOptions {
  cooldownBaseMs?: number;
  cooldownMaxMs?: number;
  failureThreshold?: number;
  now?: () => number;
  initialProfiles?: CreateContainerInput[];
}

const VALID_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;

function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase();
}

function dedupeTags(tags: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(trimmed);
    }
  }
  return result;
}

function inferTierBonus(tierOrModel?: string): number {
  if (!tierOrModel) return 0;
  const text = tierOrModel.toLowerCase();
  if (/\b(flash|mini|haiku|free)\b/.test(text)) return -5;
  if (/\b(ultra|opus|o3-pro|deep think|max)\b/.test(text)) return 15;
  if (/\b(pro|sonnet|o3|o1|plus|4\.5|4o|2\.5|grok 3)\b/.test(text)) return 10;
  return 0;
}

export function validateContainerUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) {
    throw new Error('Container URL must be a non-empty http(s) URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid container URL "${url}".`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(
      `Unsupported container URL protocol "${parsed.protocol}". Only http: and https: are allowed.`
    );
  }
  return trimmed;
}

export function buildContainerPartition(id: string): string {
  const trimmed = id.trim();
  if (
    !trimmed ||
    !VALID_ID_PATTERN.test(trimmed) ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..')
  ) {
    throw new Error(
      `Invalid container id "${id}". Use only letters, numbers, ".", "_", or "-" (without "..").`
    );
  }
  return `persist:container-${trimmed}`;
}

export class ContainerManager {
  private readonly containers = new Map<string, ContainerProfile>();
  private readonly cooldownBaseMs: number;
  private readonly cooldownMaxMs: number;
  private readonly failureThreshold: number;
  private readonly now: () => number;

  constructor(options: ContainerManagerOptions = {}) {
    this.cooldownBaseMs = options.cooldownBaseMs ?? 30_000;
    this.cooldownMaxMs = options.cooldownMaxMs ?? 10 * 60_000;
    this.failureThreshold = options.failureThreshold ?? 2;
    this.now = options.now ?? (() => Date.now());

    if (options.initialProfiles) {
      for (const profile of options.initialProfiles) {
        this.createContainer(profile);
      }
    }
  }

  static createDefaultContainers(options: ContainerManagerOptions = {}): ContainerManager {
    const manager = new ContainerManager(options);
    for (const provider of ALL_PROVIDERS) {
      manager.createContainer({
        id: `${provider}-default`,
        provider,
        label: PROVIDER_DEFAULTS[provider].label,
      });
    }
    return manager;
  }

  createContainer(input: CreateContainerInput): ContainerProfile {
    const partition = buildContainerPartition(input.id);
    if (this.containers.has(input.id)) {
      throw new Error(`Container "${input.id}" already exists.`);
    }
    const defaults = PROVIDER_DEFAULTS[input.provider];
    if (!defaults) {
      throw new Error(`Unsupported provider "${String(input.provider)}".`);
    }

    const baseCapabilities = input.capabilities
      ? dedupeTags(input.capabilities)
      : [...defaults.defaultCapabilities];

    const computedTierRank =
      input.tierRank ??
      defaults.baseTierRank + inferTierBonus(`${input.detectedTier ?? ''} ${input.detectedModel ?? ''}`);

    const profile: ContainerProfile = {
      id: input.id,
      label: input.label?.trim() || defaults.label,
      provider: input.provider,
      partition,
      url: input.url?.trim() ? validateContainerUrl(input.url) : defaults.url,
      detectedTier: input.detectedTier,
      detectedModel: input.detectedModel,
      capabilities: baseCapabilities,
      status: input.status ?? 'ready',
      tierRank: computedTierRank,
      failureCount: 0,
      cooldownUntil: null,
      lastUsedAt: null,
    };

    this.containers.set(profile.id, profile);
    return this.cloneProfile(profile);
  }

  ensureContainer(input: CreateContainerInput): ContainerProfile {
    const partition = buildContainerPartition(input.id);
    const existing = this.containers.get(input.id);
    if (!existing) {
      return this.createContainer(input);
    }

    existing.partition = partition;
    if (input.label !== undefined && input.label.trim()) {
      existing.label = input.label.trim();
    }
    if (input.url !== undefined && input.url.trim()) {
      existing.url = validateContainerUrl(input.url);
    }
    if (input.capabilities !== undefined) {
      existing.capabilities = dedupeTags(input.capabilities);
    }
    if (input.detectedTier !== undefined) {
      existing.detectedTier = input.detectedTier;
    }
    if (input.detectedModel !== undefined) {
      existing.detectedModel = input.detectedModel;
    }
    if (input.status !== undefined) {
      existing.status = input.status;
    }
    if (input.tierRank !== undefined) {
      existing.tierRank = input.tierRank;
    } else if (input.detectedTier !== undefined || input.detectedModel !== undefined) {
      const defaults = PROVIDER_DEFAULTS[existing.provider];
      existing.tierRank =
        defaults.baseTierRank +
        inferTierBonus(`${existing.detectedTier ?? ''} ${existing.detectedModel ?? ''}`);
    }

    return this.cloneProfile(existing);
  }

  releaseContainer(id: string): ContainerProfile {
    const profile = this.requireContainer(id);
    profile.status = 'ready';
    profile.lastError = undefined;
    profile.cooldownUntil = null;
    return this.cloneProfile(profile);
  }

  getContainer(id: string): ContainerProfile | undefined {
    this.refreshCooldowns();
    const profile = this.containers.get(id);
    return profile ? this.cloneProfile(profile) : undefined;
  }

  listContainers(): ContainerProfile[] {
    this.refreshCooldowns();
    return Array.from(this.containers.values()).map((c) => this.cloneProfile(c));
  }

  removeContainer(id: string): boolean {
    return this.containers.delete(id);
  }

  updateProfile(id: string, patch: UpdateContainerPatch): ContainerProfile {
    const profile = this.requireContainer(id);

    if (patch.label !== undefined) {
      profile.label = patch.label.trim() || profile.label;
    }
    if (patch.url !== undefined && patch.url.trim()) {
      profile.url = validateContainerUrl(patch.url);
    }
    if (patch.detectedTier !== undefined) {
      profile.detectedTier = patch.detectedTier;
    }
    if (patch.detectedModel !== undefined) {
      profile.detectedModel = patch.detectedModel;
    }
    if (patch.capabilities !== undefined) {
      profile.capabilities = dedupeTags(patch.capabilities);
    }
    if (patch.status !== undefined) {
      profile.status = patch.status;
    }
    if (patch.tierRank !== undefined) {
      profile.tierRank = patch.tierRank;
    } else if (patch.detectedTier !== undefined || patch.detectedModel !== undefined) {
      const defaults = PROVIDER_DEFAULTS[profile.provider];
      profile.tierRank =
        defaults.baseTierRank +
        inferTierBonus(`${profile.detectedTier ?? ''} ${profile.detectedModel ?? ''}`);
    }

    return this.cloneProfile(profile);
  }

  autoDetectModel(id: string, hint: AutoDetectHint): ContainerProfile {
    const profile = this.requireContainer(id);
    const combinedUrl = (hint.url ?? '').toLowerCase();
    const combinedText = `${hint.title ?? ''}\n${hint.bodyText ?? ''}`;
    const lowerText = combinedText.toLowerCase();

    if (
      /\/(login|signin|sign-in|auth)(\/|\?|$)/.test(combinedUrl) ||
      combinedUrl.includes('accounts.google.com') ||
      combinedUrl.includes('auth.openai.com')
    ) {
      profile.status = 'needs_login';
    }

    const modelPatterns: Array<{ regex: RegExp; model: string; tier: string }> = [
      { regex: /gemini\s*2\.5\s*pro/i, model: 'Gemini 2.5 Pro', tier: 'Pro' },
      { regex: /gemini\s*ultra/i, model: 'Gemini Ultra', tier: 'Ultra' },
      { regex: /gemini\s*advanced/i, model: 'Gemini Advanced', tier: 'Pro' },
      { regex: /gemini\s*2\.0\s*flash/i, model: 'Gemini 2.0 Flash', tier: 'Standard' },
      { regex: /claude\s*(3\.7|4)?\s*opus/i, model: 'Claude Opus', tier: 'Max' },
      { regex: /claude\s*(3\.7|3\.5|4)?\s*sonnet/i, model: 'Claude Sonnet', tier: 'Pro' },
      { regex: /claude\s*(3\.5)?\s*haiku/i, model: 'Claude Haiku', tier: 'Standard' },
      { regex: /\bo3-pro\b/i, model: 'o3-pro', tier: 'Pro' },
      { regex: /\bo3\b/i, model: 'o3', tier: 'Pro' },
      { regex: /\bo1\b/i, model: 'o1', tier: 'Pro' },
      { regex: /gpt-4o-mini/i, model: 'GPT-4o mini', tier: 'Standard' },
      { regex: /gpt-4o/i, model: 'GPT-4o', tier: 'Plus' },
      { regex: /chatgpt\s*plus/i, model: 'GPT-4o', tier: 'Plus' },
      { regex: /perplexity\s*pro/i, model: 'Perplexity Pro', tier: 'Pro' },
      { regex: /notebooklm\s*plus/i, model: 'NotebookLM Plus', tier: 'Plus' },
      { regex: /grok\s*3/i, model: 'Grok 3', tier: 'Pro' },
    ];

    for (const pattern of modelPatterns) {
      if (pattern.regex.test(combinedText)) {
        profile.detectedModel = pattern.model;
        profile.detectedTier = pattern.tier;
        const defaults = PROVIDER_DEFAULTS[profile.provider];
        profile.tierRank =
          defaults.baseTierRank + inferTierBonus(`${pattern.tier} ${pattern.model}`);
        break;
      }
    }

    if (!profile.detectedTier && /\b(pro|ultra|max|plus|enterprise)\b/i.test(lowerText)) {
      const match = lowerText.match(/\b(ultra|max|enterprise|pro|plus)\b/i);
      if (match) {
        const tierLabel = match[1].charAt(0).toUpperCase() + match[1].slice(1).toLowerCase();
        profile.detectedTier = tierLabel;
        const defaults = PROVIDER_DEFAULTS[profile.provider];
        profile.tierRank = defaults.baseTierRank + inferTierBonus(tierLabel);
      }
    }

    return this.cloneProfile(profile);
  }

  setStatus(id: string, status: ContainerStatus, reason?: string): ContainerProfile {
    const profile = this.requireContainer(id);
    profile.status = status;
    if (reason !== undefined) {
      profile.lastError = reason;
    } else if (status === 'ready') {
      profile.lastError = undefined;
    }
    return this.cloneProfile(profile);
  }

  markBusy(id: string): ContainerProfile {
    const profile = this.requireContainer(id);
    profile.status = 'busy';
    profile.lastUsedAt = this.now();
    return this.cloneProfile(profile);
  }

  recordSuccess(id: string): ContainerProfile {
    const profile = this.requireContainer(id);
    profile.failureCount = 0;
    profile.cooldownUntil = null;
    profile.lastError = undefined;
    profile.status = 'ready';
    profile.lastUsedAt = this.now();
    return this.cloneProfile(profile);
  }

  recordFailure(
    id: string,
    errorMessage?: string,
    options: RecordFailureOptions = {}
  ): ContainerProfile {
    const profile = this.requireContainer(id);
    const now = this.now();
    profile.failureCount += 1;
    profile.lastUsedAt = now;
    profile.lastError = errorMessage ?? 'Container request failed';

    if (options.markNeedsLogin) {
      profile.status = 'needs_login';
      profile.cooldownUntil = null;
      return this.cloneProfile(profile);
    }

    if (options.cooldownMs !== undefined || profile.failureCount >= this.failureThreshold) {
      const exponent = Math.max(0, profile.failureCount - this.failureThreshold);
      const duration =
        options.cooldownMs ??
        Math.min(this.cooldownMaxMs, this.cooldownBaseMs * Math.pow(2, exponent));
      profile.cooldownUntil = now + duration;
      profile.status = 'cooldown';
    } else {
      profile.status = 'error';
    }

    return this.cloneProfile(profile);
  }

  clearCooldown(id: string): ContainerProfile {
    const profile = this.requireContainer(id);
    profile.failureCount = 0;
    profile.cooldownUntil = null;
    profile.lastError = undefined;
    profile.status = 'ready';
    return this.cloneProfile(profile);
  }

  refreshCooldowns(): void {
    const now = this.now();
    for (const profile of this.containers.values()) {
      if (
        profile.status === 'cooldown' &&
        profile.cooldownUntil !== null &&
        now >= profile.cooldownUntil
      ) {
        profile.status = 'ready';
        profile.cooldownUntil = null;
      }
    }
  }

  isAvailable(profile: ContainerProfile): boolean {
    if (profile.status === 'busy' || profile.status === 'needs_login' || profile.status === 'error') {
      return false;
    }
    if (profile.status === 'cooldown') {
      if (profile.cooldownUntil !== null && this.now() < profile.cooldownUntil) {
        return false;
      }
    }
    return true;
  }

  selectBestContainer(task: ContainerTaskCriteria = {}): ContainerProfile | null {
    this.refreshCooldowns();

    const excluded = new Set(task.excludeIds ?? []);
    const required = (task.requiredCapabilities ?? []).map(normalizeTag);
    const preferred = (task.preferredCapabilities ?? []).map(normalizeTag);

    const candidates = Array.from(this.containers.values()).filter((profile) => {
      if (excluded.has(profile.id)) return false;
      if (!this.isAvailable(profile)) return false;
      if (task.minTierRank !== undefined && profile.tierRank < task.minTierRank) return false;

      if (required.length > 0) {
        const caps = profile.capabilities.map(normalizeTag);
        const hasAll = required.every((req) =>
          caps.some((cap) => cap === req || cap.includes(req))
        );
        if (!hasAll) return false;
      }
      return true;
    });

    if (candidates.length === 0) {
      return null;
    }

    const scoreCandidate = (profile: ContainerProfile): number => {
      const caps = profile.capabilities.map(normalizeTag);
      let score = profile.tierRank;

      for (const pref of preferred) {
        if (caps.some((cap) => cap === pref || cap.includes(pref))) {
          score += 20;
        }
      }

      if (task.preferredProvider && profile.provider === task.preferredProvider) {
        score += 15;
      }

      score -= profile.failureCount * 10;
      return score;
    };

    candidates.sort((a, b) => {
      const scoreDiff = scoreCandidate(b) - scoreCandidate(a);
      if (scoreDiff !== 0) return scoreDiff;

      // Prefer least-recently-used container on ties
      const aUsed = a.lastUsedAt ?? 0;
      const bUsed = b.lastUsedAt ?? 0;
      if (aUsed !== bUsed) return aUsed - bUsed;

      return a.id.localeCompare(b.id);
    });

    return this.cloneProfile(candidates[0]);
  }

  toJSON(): ContainerProfile[] {
    return this.listContainers();
  }

  private requireContainer(id: string): ContainerProfile {
    const profile = this.containers.get(id);
    if (!profile) {
      throw new Error(`Container "${id}" not found.`);
    }
    return profile;
  }

  private cloneProfile(profile: ContainerProfile): ContainerProfile {
    return {
      ...profile,
      capabilities: [...profile.capabilities],
    };
  }
}
