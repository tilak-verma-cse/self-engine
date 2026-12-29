import { z } from 'zod';

export const DISCOVERY_STAGES = ['explore', 'cross_check', 'synthesize', 'critique'] as const;

export const DiscoveryStageSchema = z.enum(DISCOVERY_STAGES);
export type DiscoveryStage = z.infer<typeof DiscoveryStageSchema>;

export const DiscoveryStatusSchema = z.enum(['active', 'completed', 'handed_off', 'archived']);
export type DiscoveryStatus = z.infer<typeof DiscoveryStatusSchema>;

export const EvidenceStanceSchema = z.enum(['supporting', 'contradicting', 'neutral']);
export type EvidenceStance = z.infer<typeof EvidenceStanceSchema>;

export const EvidenceItemSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  claim: z.string().min(1),
  source: z.string().min(1),
  confidence: z.number().min(0).max(1),
  stance: EvidenceStanceSchema,
  verified: z.boolean().default(false),
  tags: z.array(z.string()).default([]),
  contradiction: z.boolean().optional(),
  contradictsIds: z.array(z.string()).optional(),
  notes: z.string().optional(),
  createdAt: z.string()
});
export type EvidenceItem = z.infer<typeof EvidenceItemSchema>;

export const HypothesisStatusSchema = z.enum(['open', 'supported', 'refuted', 'uncertain']);
export type HypothesisStatus = z.infer<typeof HypothesisStatusSchema>;

export const HypothesisSchema = z.object({
  id: z.string().min(1),
  statement: z.string().min(1),
  status: HypothesisStatusSchema.default('open'),
  evidenceIds: z.array(z.string()).default([])
});
export type Hypothesis = z.infer<typeof HypothesisSchema>;

export const KnowledgeDocKindSchema = z.enum(['file', 'pdf', 'note', 'url']);
export type KnowledgeDocKind = z.infer<typeof KnowledgeDocKindSchema>;

export const KnowledgeDocSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  kind: KnowledgeDocKindSchema,
  content: z.string().default(''),
  pathOrUrl: z.string().default(''),
  tags: z.array(z.string()).default([]),
  createdAt: z.string()
});
export type KnowledgeDoc = z.infer<typeof KnowledgeDocSchema>;

export const DiscoveryReportSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  title: z.string().min(1),
  summary: z.string(),
  keyFindings: z.array(z.string()).default([]),
  contradictions: z.array(z.string()).default([]),
  followUpQuestions: z.array(z.string()).default([]),
  recommendedNextSteps: z.array(z.string()).default([]),
  markdown: z.string(),
  generatedAt: z.string()
});
export type DiscoveryReport = z.infer<typeof DiscoveryReportSchema>;

export const DiscoveryMissionSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  prompt: z.string().min(1),
  stage: DiscoveryStageSchema.default('explore'),
  status: DiscoveryStatusSchema.default('active'),
  hypotheses: z.array(HypothesisSchema).default([]),
  evidence: z.array(EvidenceItemSchema).default([]),
  docs: z.array(KnowledgeDocSchema).default([]),
  report: DiscoveryReportSchema.optional(),
  handoffMissionId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type DiscoveryMission = z.infer<typeof DiscoveryMissionSchema>;
