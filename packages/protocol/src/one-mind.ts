import { z } from 'zod';

export const SeatProviderSchema = z.enum([
  'Gemini',
  'Claude',
  'ChatGPT',
  'Perplexity',
  'NotebookLM',
  'Grok'
]);
export type SeatProvider = z.infer<typeof SeatProviderSchema>;

export const SeatSourceSchema = z.enum(['web', 'cli', 'remote']);
export type SeatSource = z.infer<typeof SeatSourceSchema>;

export const SeatStatusSchema = z.enum(['ready', 'busy', 'cooldown', 'needs_login']);
export type SeatStatus = z.infer<typeof SeatStatusSchema>;

export const StageCheckReasonSchema = z.enum([
  'login_required',
  'captcha_detected',
  'bot_check_detected',
  'manual_review'
]);
export type StageCheckReason = z.infer<typeof StageCheckReasonSchema>;

export const StageCheckStateSchema = z.object({
  loginClear: z.boolean(),
  captchaClear: z.boolean(),
  botCheckClear: z.boolean(),
  readyClear: z.boolean(),
  passedCount: z.number().int().min(0).max(4),
  totalCount: z.literal(4),
  label: z.string(),
  reason: StageCheckReasonSchema.nullable().optional(),
  message: z.string().nullable().optional(),
  checkedAt: z.string()
});
export type StageCheckState = z.infer<typeof StageCheckStateSchema>;

export const OneMindSeatSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  provider: SeatProviderSchema,
  url: z.string(),
  capabilities: z.array(z.string()),
  source: SeatSourceSchema,
  status: SeatStatusSchema,
  tierRank: z.number(),
  assignedRole: z.string().nullable(),
  assignedStepId: z.string().nullable(),
  cooldownUntil: z.string().nullable(),
  stagedOverlay: z.string(),
  livePreview: z.string(),
  stageChecks: StageCheckStateSchema,
  workerId: z.string().nullable().optional(),
  containerId: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type OneMindSeat = z.infer<typeof OneMindSeatSchema>;

export const RoutingSourceSchema = z.enum(['gemini', 'local-fallback']);
export type RoutingSource = z.infer<typeof RoutingSourceSchema>;

export const SeatRoutingDecisionSchema = z.object({
  seatId: z.string().nullable(),
  seatName: z.string().nullable(),
  confidence: z.number().min(0).max(1),
  latencyMs: z.number().min(1),
  rationale: z.string(),
  source: RoutingSourceSchema,
  autoRouted: z.boolean()
});
export type SeatRoutingDecision = z.infer<typeof SeatRoutingDecisionSchema>;

export const MissionStepStatusSchema = z.enum(['pending', 'running', 'done', 'failed']);
export type MissionStepStatus = z.infer<typeof MissionStepStatusSchema>;

export const MissionStepSchema = z.object({
  id: z.string(),
  missionId: z.string(),
  orderIndex: z.number().int().nonnegative(),
  label: z.string(),
  requiredCapability: z.string(),
  role: z.string(),
  seatId: z.string().nullable(),
  seatName: z.string().nullable(),
  pinnedSeatId: z.string().nullable(),
  autoRouted: z.boolean(),
  routingConfidence: z.number().nullable(),
  routingLatencyMs: z.number().nullable(),
  routingSource: RoutingSourceSchema.nullable(),
  status: MissionStepStatusSchema,
  progress: z.number().min(0).max(100),
  streamedResult: z.string(),
  outputChunks: z.array(z.string()),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable()
});
export type MissionStep = z.infer<typeof MissionStepSchema>;

export const EvidenceRubricSchema = z.object({
  score: z.number().min(0).max(5),
  label: z.string(),
  rationale: z.string(),
  source: RoutingSourceSchema,
  latencyMs: z.number().min(0)
});
export type EvidenceRubric = z.infer<typeof EvidenceRubricSchema>;

export const OneMindMissionEvidenceSchema = z.object({
  id: z.string(),
  claim: z.string(),
  source: z.string(),
  confidence: z.number().min(0).max(1)
});
export type OneMindMissionEvidence = z.infer<typeof OneMindMissionEvidenceSchema>;

export const OneMindMissionKindSchema = z.enum(['discovery', 'build']);
export type OneMindMissionKind = z.infer<typeof OneMindMissionKindSchema>;

export const OneMindMissionStatusSchema = z.enum(['active', 'completed', 'handed_off']);
export type OneMindMissionStatus = z.infer<typeof OneMindMissionStatusSchema>;

export const OneMindMissionSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  goal: z.string(),
  kind: OneMindMissionKindSchema,
  status: OneMindMissionStatusSchema,
  discoveryMissionId: z.string().nullable(),
  handoffSwarmTaskId: z.string().nullable(),
  steps: z.array(MissionStepSchema),
  summary: z.string(),
  evidence: z.array(OneMindMissionEvidenceSchema),
  contradictions: z.array(z.string()),
  rubric: EvidenceRubricSchema.nullable(),
  savedToKb: z.boolean(),
  savedBrainKey: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type OneMindMission = z.infer<typeof OneMindMissionSchema>;

export const ToolSafetyRiskLevelSchema = z.enum(['low', 'medium', 'high']);
export type ToolSafetyRiskLevel = z.infer<typeof ToolSafetyRiskLevelSchema>;

export const ToolSafetyDecisionSchema = z.object({
  safe: z.boolean(),
  riskLevel: ToolSafetyRiskLevelSchema,
  requiresApproval: z.boolean(),
  reason: z.string(),
  source: RoutingSourceSchema,
  latencyMs: z.number().min(0)
});
export type ToolSafetyDecision = z.infer<typeof ToolSafetyDecisionSchema>;

export const NeedsYouKindSchema = z.enum(['login', 'tool', 'bot_check', 'escalation']);
export type NeedsYouKind = z.infer<typeof NeedsYouKindSchema>;

export const NeedsYouStatusSchema = z.enum(['pending', 'approved', 'rejected']);
export type NeedsYouStatus = z.infer<typeof NeedsYouStatusSchema>;

export const ToolTierSchema = z.enum(['read', 'write', 'exec']);
export type ToolTier = z.infer<typeof ToolTierSchema>;

export const NeedsYouItemRecordSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  kind: NeedsYouKindSchema,
  status: NeedsYouStatusSchema,
  label: z.string(),
  code: z.string().nullable().optional(),
  seatId: z.string().nullable().optional(),
  missionId: z.string().nullable().optional(),
  stepId: z.string().nullable().optional(),
  taskId: z.string().nullable().optional(),
  approvalId: z.string().nullable().optional(),
  toolName: z.string().nullable().optional(),
  toolTier: ToolTierSchema.nullable().optional(),
  toolArgs: z.record(z.unknown()).nullable().optional(),
  safetyDecision: ToolSafetyDecisionSchema.nullable().optional(),
  toolResult: z.unknown().optional(),
  decisionNote: z.string().nullable().optional(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable()
});
export type NeedsYouItemRecord = z.infer<typeof NeedsYouItemRecordSchema>;
