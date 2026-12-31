import { z } from 'zod';
import type {
  EvidenceRubric,
  OneMindSeat,
  SeatProvider,
  SeatRoutingDecision,
  StageCheckReason,
  StageCheckState,
  ToolSafetyDecision,
  ToolTier
} from '@self-engine/protocol';

export interface RouteSeatInput {
  stepLabel: string;
  requiredCapability: string;
  role: string;
  goal?: string;
  pinnedSeatId?: string | null;
  candidates: OneMindSeat[];
}

export interface ScreenStateInput {
  seatId?: string;
  provider?: SeatProvider;
  status?: OneMindSeat['status'];
  url?: string;
  title?: string;
  bodyText?: string;
  htmlSnippet?: string;
}

export interface RubricScoreInput {
  goal: string;
  summary: string;
  evidence: Array<{ id?: string; claim: string; source: string; confidence: number }>;
  contradictions: string[];
}

export interface ToolSafetyInput {
  tool: string;
  tier: ToolTier;
  args: Record<string, unknown>;
  reason?: string;
}

export interface DecisionsReflexAdapter {
  readonly isGeminiEnabled: boolean;
  routeSeat(input: RouteSeatInput): Promise<SeatRoutingDecision>;
  evaluateScreenState(
    input: ScreenStateInput
  ): Promise<StageCheckState & { source: 'gemini' | 'local-fallback'; latencyMs: number }>;
  scoreEvidenceRubric(input: RubricScoreInput): Promise<EvidenceRubric>;
  checkToolSafety(input: ToolSafetyInput): Promise<ToolSafetyDecision>;
}

export interface GeminiDecisionsAdapterOptions {
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const DEFAULT_TIER_RANK: Record<SeatProvider, number> = {
  Claude: 90,
  Gemini: 85,
  ChatGPT: 85,
  Grok: 82,
  Perplexity: 80,
  NotebookLM: 78
};

const GeminiRouteResponseSchema = z.object({
  seatId: z.string().min(1),
  confidence: z.number().finite(),
  rationale: z.string().min(1)
});

const GeminiScreenResponseSchema = z.object({
  loginClear: z.boolean(),
  captchaClear: z.boolean(),
  botCheckClear: z.boolean(),
  readyClear: z.boolean(),
  reason: z
    .enum(['login_required', 'captcha_detected', 'bot_check_detected', 'manual_review'])
    .nullable()
    .optional(),
  message: z.string().nullable().optional()
});

const GeminiRubricResponseSchema = z.object({
  score: z.number().finite(),
  rationale: z.string().min(1)
});

const GeminiToolSafetyResponseSchema = z.object({
  safe: z.boolean(),
  riskLevel: z.enum(['low', 'medium', 'high']),
  reason: z.string().min(1)
});

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function measureLatencyMs(startMs: number, nowFn: () => number): number {
  return Math.max(1, Math.round(nowFn() - startMs));
}

function isCandidateReady(seat: OneMindSeat, nowMs: number): boolean {
  if (seat.status === 'ready') return true;
  if (seat.status === 'cooldown' && seat.cooldownUntil) {
    const untilMs = Date.parse(seat.cooldownUntil);
    if (Number.isFinite(untilMs) && untilMs <= nowMs) {
      return true;
    }
  }
  return false;
}

function effectiveTierRank(seat: OneMindSeat): number {
  if (typeof seat.tierRank === 'number' && Number.isFinite(seat.tierRank) && seat.tierRank > 0) {
    return seat.tierRank;
  }
  return DEFAULT_TIER_RANK[seat.provider] ?? 75;
}

function evaluateDeterministicScreenChecks(
  input: ScreenStateInput,
  nowMs: number
): StageCheckState {
  const url = input.url ?? '';
  const text = [input.title ?? '', input.bodyText ?? '', input.htmlSnippet ?? '']
    .filter(Boolean)
    .join('\n');

  const loginUrlPattern = /\/(login|signin|sign-in|log-in|auth)(\/|\?|$)/i;
  const loginDomainPattern = /(?:accounts\.google\.com|auth\.openai\.com)/i;
  const loginTextPattern = /(?:sign in to continue|please sign in|please log in)/i;

  const captchaPattern =
    /(?:recaptcha|hcaptcha|turnstile|altcha|captcha|verify you are human|i'm not a robot)/i;

  const botCheckPattern =
    /(?:checking your browser|just a moment|cloudflare|ddos-guard|bot detection|unusual traffic|security check|attention required)/i;

  const loginClear = !(
    input.status === 'needs_login' ||
    loginUrlPattern.test(url) ||
    loginDomainPattern.test(url) ||
    loginTextPattern.test(text)
  );
  const captchaClear = !captchaPattern.test(text) && !captchaPattern.test(url);
  const botCheckClear = !botCheckPattern.test(text) && !botCheckPattern.test(url);
  const readyClear =
    loginClear &&
    captchaClear &&
    botCheckClear &&
    input.status !== 'cooldown' &&
    input.status !== 'needs_login';

  const passedCount = [loginClear, captchaClear, botCheckClear, readyClear].filter(Boolean).length;
  let reason: StageCheckReason | null = null;
  let message: string | null = null;

  if (!loginClear) {
    reason = 'login_required';
    message = 'Sign-in or session authentication required before this seat can run.';
  } else if (!captchaClear) {
    reason = 'captcha_detected';
    message = 'CAPTCHA challenge detected on seat stage.';
  } else if (!botCheckClear) {
    reason = 'bot_check_detected';
    message = 'Browser / bot verification challenge detected on seat stage.';
  } else if (!readyClear) {
    reason = 'manual_review';
    message = 'Seat is currently in cooldown or not ready.';
  }

  return {
    loginClear,
    captchaClear,
    botCheckClear,
    readyClear,
    passedCount,
    totalCount: 4,
    label: `${passedCount}/4 checks clear`,
    reason,
    message,
    checkedAt: new Date(nowMs).toISOString()
  };
}

function detectSensitivePathInArgs(args: Record<string, unknown>): string | null {
  const candidates: string[] = [];
  for (const key of ['path', 'filePath', 'cwd', 'repoDir', 'dir']) {
    const val = args[key];
    if (typeof val === 'string' && val.length > 0) {
      candidates.push(val);
    }
  }
  if (Array.isArray(args.paths)) {
    for (const p of args.paths) {
      if (typeof p === 'string' && p.length > 0) {
        candidates.push(p);
      }
    }
  }
  for (const raw of candidates) {
    const norm = raw.replace(/\\/g, '/');
    if (/(?:^|\/)\.env(?:\.|$)/i.test(norm) || /(?:^|\/)\.git(?:\/|$)/i.test(norm)) {
      return raw;
    }
  }
  return null;
}

function detectRecursiveForceRm(segment: string): boolean {
  const tokens = segment.trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const base = tokens[i].replace(/^.*\//, '');
    if (base !== 'rm') continue;

    let hasRecursive = false;
    let hasForce = false;
    for (let j = i + 1; j < tokens.length; j++) {
      const tok = tokens[j];
      if (tok === '--') break;
      if (tok === '--recursive') {
        hasRecursive = true;
      } else if (tok === '--force') {
        hasForce = true;
      } else if (/^-[a-zA-Z]+$/.test(tok)) {
        if (/[rR]/.test(tok)) hasRecursive = true;
        if (/f/.test(tok)) hasForce = true;
      }
      if (hasRecursive && hasForce) {
        return true;
      }
    }
  }
  return false;
}

function detectForceGitPush(segment: string): boolean {
  const tokens = segment.trim().split(/\s+/).filter(Boolean);
  let gitIdx = -1;
  for (let i = 0; i < tokens.length; i++) {
    const base = tokens[i].replace(/^.*\//, '');
    if (base === 'git') {
      gitIdx = i;
      break;
    }
  }
  if (gitIdx === -1) return false;

  const pushIdx = tokens.indexOf('push', gitIdx + 1);
  if (pushIdx === -1) return false;

  for (let j = pushIdx + 1; j < tokens.length; j++) {
    const tok = tokens[j];
    if (tok === '--force' || tok === '-f' || tok === '--force-with-lease' || tok.startsWith('--force-with-lease=')) {
      return true;
    }
    if (/^-[a-zA-Z]*f[a-zA-Z]*$/.test(tok)) {
      return true;
    }
  }
  return false;
}

function detectDestructiveCommand(args: Record<string, unknown>): string | null {
  const command = typeof args.command === 'string' ? args.command : '';
  const cmdArgs = Array.isArray(args.args) ? args.args.map((a) => String(a)).join(' ') : '';
  const full = `${command} ${cmdArgs}`.trim();
  if (!full) return null;

  const segments = full.split(/(?:&&|\|\||[;|\n])+/).filter((s) => s.trim().length > 0);
  for (const seg of segments) {
    if (detectRecursiveForceRm(seg)) {
      return 'recursive forced deletion (rm -rf)';
    }
    if (detectForceGitPush(seg)) {
      return 'force push (git push --force)';
    }
  }

  const patterns: Array<{ re: RegExp; label: string }> = [
    { re: /\bsudo\b/i, label: 'privileged command (sudo)' },
    {
      re: /\bcurl\b[^|\n]*\|\s*(?:(?:\/[^\s|;]+\/)?env\s+)?(?:\/[^\s|;]+\/)?(?:ba|z|da|a|k)?sh\b/i,
      label: 'piped remote script execution (curl | sh)'
    },
    {
      re: /\bwget\b[^|\n]*\|\s*(?:(?:\/[^\s|;]+\/)?env\s+)?(?:\/[^\s|;]+\/)?(?:ba|z|da|a|k)?sh\b/i,
      label: 'piped remote script execution (wget | sh)'
    },
    { re: /\bmkfs(?:\.[a-z0-9]+)?\b/i, label: 'filesystem format (mkfs)' },
    { re: /\bdd\s+if=/i, label: 'raw block device write (dd if=)' }
  ];

  for (const { re, label } of patterns) {
    if (re.test(full)) return label;
  }
  return null;
}

function extractGeminiJsonText(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const candidates = (payload as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const first = candidates[0] as { content?: { parts?: Array<{ text?: unknown }> } };
  const text = first?.content?.parts?.[0]?.text;
  if (typeof text !== 'string' || !text.trim()) return null;
  const trimmed = text.trim();
  const fenceMatch = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i.exec(trimmed);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

export class GeminiDecisionsAdapter implements DecisionsReflexAdapter {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(options: GeminiDecisionsAdapterOptions = {}) {
    this.apiKey =
      options.apiKey !== undefined
        ? options.apiKey.trim()
        : (process.env.GEMINI_API_KEY ?? '').trim();
    this.model =
      options.model?.trim() ||
      (process.env.GEMINI_DECISIONS_MODEL ?? '').trim() ||
      'gemini-2.5-flash';
    this.timeoutMs = options.timeoutMs ?? 4000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());
  }

  get isGeminiEnabled(): boolean {
    return this.apiKey.length > 0;
  }

  private async callGemini<T>(prompt: string, schema: z.ZodType<T>): Promise<T | null> {
    if (!this.isGeminiEnabled || typeof this.fetchImpl !== 'function') {
      return null;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();

    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        this.model
      )}:generateContent?key=${encodeURIComponent(this.apiKey)}`;

      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [{ text: prompt }]
            }
          ],
          generationConfig: {
            responseMimeType: 'application/json',
            temperature: 0.1
          }
        }),
        signal: controller.signal
      });

      if (!response.ok) {
        return null;
      }

      const rawBody = (await response.json()) as unknown;
      const jsonText = extractGeminiJsonText(rawBody);
      if (!jsonText) return null;

      const parsedJson = JSON.parse(jsonText) as unknown;
      const validated = schema.safeParse(parsedJson);
      return validated.success ? validated.data : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async routeSeat(input: RouteSeatInput): Promise<SeatRoutingDecision> {
    const startMs = this.now();
    const readyCandidates = input.candidates.filter((s) => isCandidateReady(s, startMs));

    if (input.pinnedSeatId) {
      const pinned = readyCandidates.find((s) => s.id === input.pinnedSeatId);
      if (pinned) {
        return {
          seatId: pinned.id,
          seatName: pinned.name,
          confidence: 0.99,
          latencyMs: measureLatencyMs(startMs, this.now),
          rationale: 'Manual override seat pinned and ready',
          source: 'local-fallback',
          autoRouted: false
        };
      }
    }

    if (readyCandidates.length === 0) {
      return {
        seatId: null,
        seatName: null,
        confidence: 0,
        latencyMs: measureLatencyMs(startMs, this.now),
        rationale: 'No ready seats available in pool',
        source: 'local-fallback',
        autoRouted: true
      };
    }

    if (this.isGeminiEnabled) {
      const prompt = [
        'You are the One Mind seat router. Select the best ready seat ID for this mission step.',
        `Step: ${input.stepLabel}`,
        `Role: ${input.role}`,
        `Required capability: ${input.requiredCapability}`,
        input.goal ? `Goal: ${input.goal}` : '',
        `Candidates JSON: ${JSON.stringify(
          readyCandidates.map((c) => ({
            id: c.id,
            name: c.name,
            provider: c.provider,
            capabilities: c.capabilities,
            tierRank: effectiveTierRank(c),
            source: c.source
          }))
        )}`,
        'Return JSON: {"seatId": string, "confidence": number (0..1), "rationale": string}.'
      ]
        .filter(Boolean)
        .join('\n');

      const gemini = await this.callGemini(prompt, GeminiRouteResponseSchema);
      if (gemini) {
        const matched = readyCandidates.find((c) => c.id === gemini.seatId);
        if (matched) {
          return {
            seatId: matched.id,
            seatName: matched.name,
            confidence: Number(clamp(gemini.confidence, 0, 1).toFixed(2)),
            latencyMs: measureLatencyMs(startMs, this.now),
            rationale: gemini.rationale,
            source: 'gemini',
            autoRouted: true
          };
        }
      }
    }

    // Deterministic local fallback scoring
    const reqLower = input.requiredCapability.trim().toLowerCase();
    const wantsWeb = /\b(web|citation|citations|fact|search|research)\b/i.test(
      `${input.requiredCapability} ${input.stepLabel} ${input.goal ?? ''}`
    );

    let bestSeat = readyCandidates[0];
    let bestRankScore = -1;
    let bestConfidence = 0.72;
    let bestRationale = '';

    for (const candidate of readyCandidates) {
      const capsLower = candidate.capabilities.map((c) => c.trim().toLowerCase());
      const exactMatch = capsLower.some((c) => c === reqLower);
      const substringMatch =
        !exactMatch &&
        reqLower.length > 0 &&
        capsLower.some((c) => c.includes(reqLower) || reqLower.includes(c));
      const tierScore = effectiveTierRank(candidate) / 1000;
      const hasWebCap = capsLower.some(
        (c) => c.includes('web') || c.includes('citation')
      );
      const webBonus = wantsWeb && hasWebCap ? 0.05 : 0;

      const capBonus = exactMatch ? 0.5 : substringMatch ? 0.25 : 0;
      const rankScore = capBonus + tierScore + webBonus;

      const rawConf = exactMatch
        ? 0.35 + rankScore
        : substringMatch
          ? 0.55 + rankScore
          : 0.7 + tierScore;
      const confidence = Number(clamp(rawConf, 0.72, 0.98).toFixed(2));

      if (rankScore > bestRankScore) {
        bestRankScore = rankScore;
        bestSeat = candidate;
        bestConfidence = confidence;
        bestRationale = exactMatch
          ? `Exact capability match for "${input.requiredCapability}" (tierRank ${effectiveTierRank(candidate)})`
          : substringMatch
            ? `Partial capability match for "${input.requiredCapability}" (tierRank ${effectiveTierRank(candidate)})`
            : `Best available fallback seat (tierRank ${effectiveTierRank(candidate)})`;
      }
    }

    return {
      seatId: bestSeat.id,
      seatName: bestSeat.name,
      confidence: bestConfidence,
      latencyMs: measureLatencyMs(startMs, this.now),
      rationale: bestRationale,
      source: 'local-fallback',
      autoRouted: true
    };
  }

  async evaluateScreenState(
    input: ScreenStateInput
  ): Promise<StageCheckState & { source: 'gemini' | 'local-fallback'; latencyMs: number }> {
    const startMs = this.now();
    const deterministic = evaluateDeterministicScreenChecks(input, startMs);

    if (this.isGeminiEnabled) {
      const prompt = [
        'Inspect this web AI container stage state and classify 4 safety checks.',
        JSON.stringify({
          seatId: input.seatId,
          provider: input.provider,
          status: input.status,
          url: input.url,
          title: input.title,
          bodyText: input.bodyText?.slice(0, 2000),
          htmlSnippet: input.htmlSnippet?.slice(0, 2000)
        }),
        'Return JSON: {"loginClear": boolean, "captchaClear": boolean, "botCheckClear": boolean, "readyClear": boolean, "reason": "login_required"|"captcha_detected"|"bot_check_detected"|"manual_review"|null, "message": string|null}.'
      ].join('\n');

      const gemini = await this.callGemini(prompt, GeminiScreenResponseSchema);
      if (gemini) {
        // Deterministic safety patterns always take precedence (AND-combined)
        const loginClear = deterministic.loginClear && gemini.loginClear;
        const captchaClear = deterministic.captchaClear && gemini.captchaClear;
        const botCheckClear = deterministic.botCheckClear && gemini.botCheckClear;
        const readyClear =
          deterministic.readyClear &&
          gemini.readyClear &&
          loginClear &&
          captchaClear &&
          botCheckClear;
        const passedCount = [loginClear, captchaClear, botCheckClear, readyClear].filter(
          Boolean
        ).length;

        let reason: StageCheckReason | null = deterministic.reason ?? gemini.reason ?? null;
        if (!loginClear) reason = 'login_required';
        else if (!captchaClear) reason = 'captcha_detected';
        else if (!botCheckClear) reason = 'bot_check_detected';
        else if (!readyClear && !reason) reason = 'manual_review';
        else if (readyClear) reason = null;

        const message = !readyClear
          ? deterministic.message ?? gemini.message ?? 'Stage check requires user review.'
          : null;

        return {
          loginClear,
          captchaClear,
          botCheckClear,
          readyClear,
          passedCount,
          totalCount: 4,
          label: `${passedCount}/4 checks clear`,
          reason,
          message,
          checkedAt: new Date(this.now()).toISOString(),
          source: 'gemini',
          latencyMs: measureLatencyMs(startMs, this.now)
        };
      }
    }

    return {
      ...deterministic,
      source: 'local-fallback',
      latencyMs: measureLatencyMs(startMs, this.now)
    };
  }

  async scoreEvidenceRubric(input: RubricScoreInput): Promise<EvidenceRubric> {
    const startMs = this.now();

    if (this.isGeminiEnabled) {
      const prompt = [
        'Score the evidence quality rubric (1.0 to 5.0) for this discovery mission.',
        JSON.stringify({
          goal: input.goal,
          summary: input.summary,
          evidence: input.evidence,
          contradictions: input.contradictions
        }),
        'Return JSON: {"score": number (1.0..5.0), "rationale": string}.'
      ].join('\n');

      const gemini = await this.callGemini(prompt, GeminiRubricResponseSchema);
      if (gemini) {
        const clamped = Number(clamp(gemini.score, 1.0, 5.0).toFixed(1));
        return {
          score: clamped,
          label: `Rubric ${clamped.toFixed(1)}/5`,
          rationale: gemini.rationale,
          source: 'gemini',
          latencyMs: measureLatencyMs(startMs, this.now)
        };
      }
    }

    const evCount = input.evidence.length;
    const avgConf =
      evCount > 0
        ? input.evidence.reduce((sum, item) => sum + clamp(item.confidence, 0, 1), 0) / evCount
        : 0;
    const raw =
      2.8 +
      avgConf * 1.45 +
      Math.min(0.45, evCount * 0.15) +
      (input.contradictions.length > 0 ? 0.2 : 0) +
      (input.summary.trim().length > 40 ? 0.15 : 0);
    const capped = evCount === 0 ? Math.min(2.5, raw) : raw;
    const score = Number(clamp(capped, 1.0, 5.0).toFixed(1));

    return {
      score,
      label: `Rubric ${score.toFixed(1)}/5`,
      rationale:
        evCount === 0
          ? 'No verified evidence items recorded yet.'
          : `Scored ${evCount} evidence item(s) (avg confidence ${Math.round(avgConf * 100)}%) and ${input.contradictions.length} contradiction(s).`,
      source: 'local-fallback',
      latencyMs: measureLatencyMs(startMs, this.now)
    };
  }

  async checkToolSafety(input: ToolSafetyInput): Promise<ToolSafetyDecision> {
    const startMs = this.now();

    const sensitivePath = detectSensitivePathInArgs(input.args);
    const destructiveCmd = input.tier === 'exec' ? detectDestructiveCommand(input.args) : null;
    const deterministicUnsafeReason = sensitivePath
      ? `Sensitive path "${sensitivePath}" blocked by safety policy`
      : destructiveCmd
        ? `Destructive command pattern detected: ${destructiveCmd}`
        : null;

    if (this.isGeminiEnabled) {
      const prompt = [
        'Evaluate the safety of this local tool invocation.',
        JSON.stringify({
          tool: input.tool,
          tier: input.tier,
          args: input.args,
          reason: input.reason
        }),
        'Return JSON: {"safe": boolean, "riskLevel": "low"|"medium"|"high", "reason": string}.'
      ].join('\n');

      const gemini = await this.callGemini(prompt, GeminiToolSafetyResponseSchema);
      if (gemini) {
        const safe = deterministicUnsafeReason ? false : gemini.safe;
        const riskLevel = deterministicUnsafeReason ? 'high' : gemini.riskLevel;
        return {
          safe,
          riskLevel,
          requiresApproval: input.tier !== 'read',
          reason: deterministicUnsafeReason ?? gemini.reason,
          source: 'gemini',
          latencyMs: measureLatencyMs(startMs, this.now)
        };
      }
    }

    if (input.tier === 'read') {
      return {
        safe: !sensitivePath,
        riskLevel: sensitivePath ? 'high' : 'low',
        requiresApproval: false,
        reason: sensitivePath
          ? `Sensitive path "${sensitivePath}" flagged by safety policy`
          : 'Scoped read-only inspection within allowedRoots',
        source: 'local-fallback',
        latencyMs: measureLatencyMs(startMs, this.now)
      };
    }

    if (deterministicUnsafeReason) {
      return {
        safe: false,
        riskLevel: 'high',
        requiresApproval: true,
        reason: deterministicUnsafeReason,
        source: 'local-fallback',
        latencyMs: measureLatencyMs(startMs, this.now)
      };
    }

    return {
      safe: true,
      riskLevel: 'medium',
      requiresApproval: true,
      reason:
        input.tier === 'write'
          ? `Scoped write tool "${input.tool}" requires explicit approval`
          : `Scoped command execution "${input.tool}" requires explicit approval`,
      source: 'local-fallback',
      latencyMs: measureLatencyMs(startMs, this.now)
    };
  }
}
