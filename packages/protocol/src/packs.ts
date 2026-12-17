import { z } from 'zod';

export const WorkflowPackIdSchema = z.enum(['software-company', 'discovery-lab']);
export type WorkflowPackId = z.infer<typeof WorkflowPackIdSchema>;

export const WorkflowPackDepartmentSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  ownedPaths: z.array(z.string()).default([])
});
export type WorkflowPackDepartment = z.infer<typeof WorkflowPackDepartmentSchema>;

export const WorkflowPackSchema = z.object({
  id: WorkflowPackIdSchema,
  name: z.string().min(1),
  description: z.string(),
  departments: z.array(WorkflowPackDepartmentSchema),
  brainTemplates: z.record(z.string())
});
export type WorkflowPack = z.infer<typeof WorkflowPackSchema>;

export const WORKFLOW_PACKS: WorkflowPack[] = [
  {
    id: 'software-company',
    name: 'Software Company',
    description:
      'Building Mode: Architecture, Backend, Frontend, and QA departments for shipping production software.',
    departments: [
      {
        name: 'architecture',
        description: 'System design, RFCs, and cross-cutting protocol contracts',
        ownedPaths: ['docs/**', 'packages/protocol/**']
      },
      {
        name: 'backend',
        description: 'Hub APIs, storage, governance, and server logic',
        ownedPaths: ['packages/backend/**', 'src/**']
      },
      {
        name: 'frontend',
        description: 'Dashboard UI, components, and client state',
        ownedPaths: ['packages/dashboard/**']
      },
      {
        name: 'qa',
        description: 'Automated tests, verification, and release checks',
        ownedPaths: ['tests/**', '**/tests/**']
      }
    ],
    brainTemplates: {
      architecture: [
        '# Architecture & Design Conventions',
        '',
        '- Keep protocol schemas backward-compatible.',
        '- Prefer small, single-purpose modules and strict type safety.',
        '- Document breaking changes and API contracts here.'
      ].join('\n'),
      'engineering-standards': [
        '# Engineering Standards',
        '',
        '- Write unit tests for all new endpoints and state transitions.',
        '- Respect department ownedPaths; do not modify files outside task allowedPaths.',
        '- Run targeted test suites before submitting deliverables.'
      ].join('\n'),
      'release-checklist': [
        '# Release Checklist',
        '',
        '1. All builds pass cleanly.',
        '2. All unit and end-to-end tests pass.',
        '3. No uncommitted secrets or .env files.'
      ].join('\n')
    }
  },
  {
    id: 'discovery-lab',
    name: 'Discovery Lab',
    description:
      'Discovery / R&D Mode: Research, Experiments, and Synthesis departments for exploring hypotheses and writing reports.',
    departments: [
      {
        name: 'research',
        description: 'Literature review, competitive analysis, and hypothesis framing',
        ownedPaths: ['research/**', 'docs/research/**']
      },
      {
        name: 'experiments',
        description: 'Rapid prototypes, benchmarks, and feasibility spikes',
        ownedPaths: ['experiments/**', 'prototypes/**']
      },
      {
        name: 'synthesis',
        description: 'Technical memos, decision records, and research reports',
        ownedPaths: ['reports/**', 'docs/**']
      }
    ],
    brainTemplates: {
      'research-charter': [
        '# Discovery Lab Charter',
        '',
        '- Frame every mission as a falsifiable hypothesis or open question.',
        '- Cite primary sources, benchmarks, and reproducible steps in deliverables.',
        '- Prefer spec_doc and research_report outputs before committing to production code.'
      ].join('\n'),
      'experiment-log': [
        '# Experiment Log',
        '',
        'Record spike outcomes, latency/cost measurements, and dead-ends so the swarm avoids repeating failed paths.'
      ].join('\n'),
      'synthesis-template': [
        '# Research Report Template',
        '',
        '1. Question / Hypothesis',
        '2. Methodology & Evidence',
        '3. Findings & Trade-offs',
        '4. Recommendation & Next Steps'
      ].join('\n')
    }
  }
];

export function getWorkflowPack(id: WorkflowPackId): WorkflowPack {
  const parsedId = WorkflowPackIdSchema.parse(id);
  const pack = WORKFLOW_PACKS.find((p) => p.id === parsedId);
  if (!pack) {
    throw new Error(`Unknown workflow pack: ${id}`);
  }
  return pack;
}
