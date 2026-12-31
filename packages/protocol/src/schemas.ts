import { z } from 'zod';
import {
  NeedsYouItemRecordSchema,
  OneMindMissionSchema,
  OneMindSeatSchema
} from './one-mind.js';

export const GovernanceModeSchema = z.enum(['autonomous', 'supervised', 'gatekeeper']);
export type GovernanceMode = z.infer<typeof GovernanceModeSchema>;

export const CapabilityTierSchema = z.enum(['light', 'standard', 'frontier']);
export type CapabilityTier = z.infer<typeof CapabilityTierSchema>;

export const WorkerRoleSchema = z.enum([
  'cto',
  'manager',
  'architect',
  'engineer',
  'qa',
  'reviewer',
  'researcher'
]);
export type WorkerRole = z.infer<typeof WorkerRoleSchema>;

export const WorkerStatusSchema = z.enum([
  'idle',
  'busy',
  'cooldown',
  'quarantined',
  'offline'
]);
export type WorkerStatus = z.infer<typeof WorkerStatusSchema>;

export const OutputKindSchema = z.enum([
  'decomposition_plan',
  'git_patch',
  'spec_doc',
  'review',
  'research_report'
]);
export type OutputKind = z.infer<typeof OutputKindSchema>;

export const TaskKindSchema = z.enum(['mission', 'subtask']);
export type TaskKind = z.infer<typeof TaskKindSchema>;

export const TaskStatusSchema = z.enum([
  'pending_approval',
  'queued',
  'leased',
  'submitted',
  'verified',
  'rejected',
  'escalated',
  'cancelled'
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const BoardMessageKindSchema = z.enum([
  'chat',
  'dispatch',
  'deliverable',
  'verification',
  'escalation',
  'approval'
]);
export type BoardMessageKind = z.infer<typeof BoardMessageKindSchema>;

export const TIER_RANK: Record<CapabilityTier, number> = {
  light: 1,
  standard: 2,
  frontier: 3
};

export function meetsMinTier(workerTier: CapabilityTier, minTier: CapabilityTier): boolean {
  return TIER_RANK[workerTier] >= TIER_RANK[minTier];
}

export const ProjectConfigSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  governanceMode: GovernanceModeSchema.default('supervised'),
  maxSubtasksPerMission: z.number().int().min(1).max(50).default(10),
  quarantineAfterFailures: z.number().int().min(1).max(20).default(3),
  defaultLeaseTtlSec: z.number().int().min(5).max(3600).default(120),
  createdAt: z.string()
});
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

export const DepartmentSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string().min(1),
  description: z.string().default(''),
  ownedPaths: z.array(z.string()).default([]),
  managerWorkerId: z.string().nullable().default(null),
  createdAt: z.string()
});
export type Department = z.infer<typeof DepartmentSchema>;

export const WorkerProfileSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string().min(1),
  deviceId: z.string().default('local'),
  ownerLabel: z.string().default('local-user'),
  ownerEmail: z.string().nullable().default(null),
  avatarUrl: z.string().nullable().default(null),
  department: z.string().min(1),
  roles: z.array(WorkerRoleSchema).min(1),
  tier: CapabilityTierSchema.default('standard'),
  provider: z.string().min(1),
  model: z.string().default('default'),
  maxContextTokens: z.number().int().positive().default(128000),
  status: WorkerStatusSchema.default('idle'),
  activeTaskId: z.string().nullable().default(null),
  cooldownUntil: z.string().nullable().default(null),
  passCount: z.number().int().nonnegative().default(0),
  failCount: z.number().int().nonnegative().default(0),
  consecutiveFailures: z.number().int().nonnegative().default(0),
  lastHeartbeatAt: z.string(),
  createdAt: z.string()
});
export type WorkerProfile = z.infer<typeof WorkerProfileSchema>;

export const BrainDocSchema = z.object({
  projectId: z.string(),
  key: z.string().min(1),
  content: z.string(),
  version: z.number().int().nonnegative(),
  updatedBy: z.string(),
  updatedAt: z.string()
});
export type BrainDoc = z.infer<typeof BrainDocSchema>;

export const BoardMessageSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  room: z.string().default('general'),
  author: z.string(),
  kind: BoardMessageKindSchema.default('chat'),
  mentions: z.array(z.string()).default([]),
  body: z.string(),
  taskId: z.string().nullable().default(null),
  deliverableRef: z.string().nullable().default(null),
  createdAt: z.string()
});
export type BoardMessage = z.infer<typeof BoardMessageSchema>;

export const SubtaskDraftSchema = z.object({
  localId: z.string().min(1),
  title: z.string().min(1),
  target: z.string().min(1),
  minTier: CapabilityTierSchema.default('standard'),
  outputKind: OutputKindSchema.default('git_patch'),
  brief: z.string().min(1),
  allowedPaths: z.array(z.string()).default([]),
  dependsOn: z.array(z.string()).default([]),
  files: z.array(z.string()).default([])
});
export type SubtaskDraft = z.infer<typeof SubtaskDraftSchema>;

export const DecompositionPlanSchema = z.object({
  summary: z.string().min(1),
  subtasks: z.array(SubtaskDraftSchema).min(1)
});
export type DecompositionPlan = z.infer<typeof DecompositionPlanSchema>;

export const TaskRecordSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  kind: TaskKindSchema,
  parentTaskId: z.string().nullable().default(null),
  title: z.string().min(1),
  department: z.string().min(1),
  target: z.string().min(1),
  minTier: CapabilityTierSchema.default('standard'),
  outputKind: OutputKindSchema,
  brief: z.string(),
  brainKeys: z.array(z.string()).default([]),
  contextBundleRef: z.string().nullable().default(null),
  allowedPaths: z.array(z.string()).default([]),
  dependsOnTaskIds: z.array(z.string()).default([]),
  leaseTtlSec: z.number().int().positive().default(120),
  maxRetries: z.number().int().positive().default(3),
  status: TaskStatusSchema.default('queued'),
  assignedWorkerId: z.string().nullable().default(null),
  leaseExpiresAt: z.string().nullable().default(null),
  attemptCount: z.number().int().nonnegative().default(0),
  deliverableRef: z.string().nullable().default(null),
  verificationNotes: z.string().nullable().default(null),
  createdBy: z.string().default('cto'),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

export const DeliverableSchema = z.object({
  taskId: z.string(),
  workerId: z.string(),
  workerName: z.string(),
  outputKind: OutputKindSchema,
  summary: z.string(),
  patch: z.string().optional(),
  plan: DecompositionPlanSchema.optional(),
  content: z.string().optional(),
  metadata: z.record(z.unknown()).default({}),
  createdAt: z.string()
});
export type Deliverable = z.infer<typeof DeliverableSchema>;

export const ContextBundleSchema = z.object({
  taskId: z.string().optional(),
  department: z.string(),
  departmentOwnedPaths: z.array(z.string()).default([]),
  allowedPaths: z.array(z.string()).default([]),
  brainDocs: z.record(z.string()).default({}),
  files: z.record(z.string()).default({}),
  createdAt: z.string()
});
export type ContextBundle = z.infer<typeof ContextBundleSchema>;

export const RelaySubmissionSchema = z.object({
  taskId: z.string(),
  workerId: z.string(),
  rawText: z.string().min(1)
});
export type RelaySubmission = z.infer<typeof RelaySubmissionSchema>;

export const HubToWorkerMsgSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('registered'), worker: WorkerProfileSchema }),
  z.object({ type: z.literal('task:dispatch'), task: TaskRecordSchema }),
  z.object({ type: z.literal('task:cancelled'), taskId: z.string(), reason: z.string() }),
  z.object({ type: z.literal('relay:response'), taskId: z.string(), rawText: z.string() }),
  z.object({ type: z.literal('pong'), ts: z.string() }),
  z.object({ type: z.literal('error'), message: z.string() })
]);
export type HubToWorkerMsg = z.infer<typeof HubToWorkerMsgSchema>;

export const WorkerToHubMsgSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('worker:register'),
    name: z.string(),
    deviceId: z.string(),
    ownerLabel: z.string(),
    ownerEmail: z.string().nullable().optional(),
    avatarUrl: z.string().nullable().optional(),
    department: z.string(),
    roles: z.array(WorkerRoleSchema),
    tier: CapabilityTierSchema,
    provider: z.string(),
    model: z.string().optional(),
    maxContextTokens: z.number().int().positive().optional()
  }),
  z.object({ type: z.literal('worker:heartbeat'), workerId: z.string(), activeTaskId: z.string().nullable().optional() }),
  z.object({
    type: z.literal('task:complete'),
    workerId: z.string(),
    taskId: z.string(),
    deliverableRef: z.string(),
    summary: z.string()
  }),
  z.object({
    type: z.literal('task:fail'),
    workerId: z.string(),
    taskId: z.string(),
    reason: z.string()
  }),
  z.object({
    type: z.literal('worker:cooldown'),
    workerId: z.string(),
    taskId: z.string().nullable().optional(),
    retryAfterSec: z.number().positive(),
    reason: z.string()
  }),
  z.object({ type: z.literal('ping'), ts: z.string() })
]);
export type WorkerToHubMsg = z.infer<typeof WorkerToHubMsgSchema>;

export const DashboardEventMsgSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('snapshot'), project: ProjectConfigSchema, workers: z.array(WorkerProfileSchema), tasks: z.array(TaskRecordSchema), messages: z.array(BoardMessageSchema) }),
  z.object({ type: z.literal('worker:updated'), worker: WorkerProfileSchema }),
  z.object({ type: z.literal('task:updated'), task: TaskRecordSchema }),
  z.object({ type: z.literal('board:message'), message: BoardMessageSchema }),
  z.object({ type: z.literal('brain:updated'), doc: BrainDocSchema }),
  z.object({ type: z.literal('project:updated'), project: ProjectConfigSchema }),
  z.object({
    type: z.literal('onemind:snapshot'),
    seats: z.array(OneMindSeatSchema),
    missions: z.array(OneMindMissionSchema),
    needsYou: z.array(NeedsYouItemRecordSchema)
  }),
  z.object({ type: z.literal('onemind:seat_updated'), seat: OneMindSeatSchema }),
  z.object({ type: z.literal('onemind:seat_removed'), seatId: z.string() }),
  z.object({ type: z.literal('onemind:mission_updated'), mission: OneMindMissionSchema }),
  z.object({
    type: z.literal('onemind:step_stream'),
    missionId: z.string(),
    stepId: z.string(),
    chunk: z.string(),
    progress: z.number()
  }),
  z.object({ type: z.literal('onemind:needs_you_updated'), item: NeedsYouItemRecordSchema })
]);
export type DashboardEventMsg = z.infer<typeof DashboardEventMsgSchema>;
