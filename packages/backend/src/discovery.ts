import { randomUUID } from 'node:crypto';
import {
  DISCOVERY_STAGES,
  DiscoveryStageSchema,
  EvidenceStanceSchema,
  HypothesisStatusSchema,
  KnowledgeDocKindSchema,
  type DiscoveryMission,
  type DiscoveryReport,
  type DiscoveryStage,
  type EvidenceItem,
  type EvidenceStance,
  type Hypothesis,
  type HypothesisStatus,
  type KnowledgeDoc,
  type KnowledgeDocKind
} from '@self-engine/protocol';

export interface DiscoveryStore {
  get(id: string): DiscoveryMission | undefined;
  list(): DiscoveryMission[];
  save(mission: DiscoveryMission): void;
  delete?(id: string): boolean;
}

export class InMemoryDiscoveryStore implements DiscoveryStore {
  private readonly missions = new Map<string, DiscoveryMission>();

  get(id: string): DiscoveryMission | undefined {
    const m = this.missions.get(id);
    return m ? structuredClone(m) : undefined;
  }

  list(): DiscoveryMission[] {
    return Array.from(this.missions.values())
      .map((m) => structuredClone(m))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  save(mission: DiscoveryMission): void {
    this.missions.set(mission.id, structuredClone(mission));
  }

  delete(id: string): boolean {
    return this.missions.delete(id);
  }
}

export interface CreateDiscoveryMissionInput {
  title: string;
  prompt: string;
  hypotheses?: Array<string | { statement: string; status?: HypothesisStatus }>;
}

export interface IngestKnowledgeDocInput {
  title: string;
  kind: KnowledgeDocKind;
  content?: string;
  pathOrUrl?: string;
  tags?: string[];
}

export interface AddEvidenceInput {
  claim: string;
  source: string;
  confidence: number;
  stance: EvidenceStance;
  verified?: boolean;
  tags?: string[];
  contradictsIds?: string[];
  notes?: string;
  hypothesisIds?: string[];
}

export interface CrossCheckEvidenceUpdates {
  confidence?: number;
  stance?: EvidenceStance;
  verified?: boolean;
  tags?: string[];
  notes?: string;
  contradiction?: boolean;
  contradictsIds?: string[];
  hypothesisId?: string;
  hypothesisStatus?: HypothesisStatus;
}

export interface HandoffSwarmMissionInput {
  title: string;
  department: string;
  target: string;
  outputKind: 'spec_doc';
  brief: string;
  brainKeys: string[];
}

export interface DiscoveryEngineOptions {
  store?: DiscoveryStore;
}

function nowIso(): string {
  return new Date().toISOString();
}

function clampConfidence(value: number): number {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    throw new Error('confidence must be a number between 0 and 1');
  }
  return Math.max(0, Math.min(1, Number(value.toFixed(4))));
}

function normalizeTags(tags?: string[]): string[] {
  if (!Array.isArray(tags)) return [];
  return Array.from(
    new Set(
      tags
        .map((t) => String(t).trim().toLowerCase())
        .filter((t) => t.length > 0)
    )
  );
}

function hasTagOverlap(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const setA = new Set(a);
  return b.some((tag) => setA.has(tag));
}

function isContradictingStancePair(a: EvidenceStance, b: EvidenceStance): boolean {
  return (
    (a === 'supporting' && b === 'contradicting') ||
    (a === 'contradicting' && b === 'supporting')
  );
}

function recomputeContradictions(mission: DiscoveryMission): void {
  const byId = new Map(mission.evidence.map((e) => [e.id, e]));
  const linkedToHypotheses = new Map<string, Set<string>>();

  for (const h of mission.hypotheses) {
    for (const eid of h.evidenceIds) {
      let set = linkedToHypotheses.get(eid);
      if (!set) {
        set = new Set();
        linkedToHypotheses.set(eid, set);
      }
      set.add(h.id);
    }
  }

  for (const item of mission.evidence) {
    const conflicts = new Set<string>(item.contradictsIds ?? []);
    for (const other of mission.evidence) {
      if (other.id === item.id) continue;
      if (!isContradictingStancePair(item.stance, other.stance)) continue;

      const hypA = linkedToHypotheses.get(item.id);
      const hypB = linkedToHypotheses.get(other.id);
      const sharedHypothesis =
        hypA && hypB ? Array.from(hypA).some((hid) => hypB.has(hid)) : false;

      if (sharedHypothesis || hasTagOverlap(item.tags, other.tags)) {
        conflicts.add(other.id);
      }
    }

    // Keep only valid IDs that exist in this mission
    const validConflicts = Array.from(conflicts).filter((cid) => byId.has(cid) && cid !== item.id);
    item.contradictsIds = validConflicts;
    if (item.stance === 'contradicting' || validConflicts.length > 0) {
      item.contradiction = true;
    } else if (item.contradiction !== true) {
      item.contradiction = false;
    }
  }
}

function evaluateHypothesisStatus(hypothesis: Hypothesis, mission: DiscoveryMission): HypothesisStatus {
  if (hypothesis.evidenceIds.length === 0) return hypothesis.status;
  const linked = hypothesis.evidenceIds
    .map((id) => mission.evidence.find((e) => e.id === id))
    .filter((e): e is EvidenceItem => Boolean(e));
  if (linked.length === 0) return hypothesis.status;

  const hasSupport = linked.some((e) => e.stance === 'supporting');
  const hasContradict = linked.some((e) => e.stance === 'contradicting');
  const verifiedSupport = linked.some((e) => e.stance === 'supporting' && e.verified);
  const verifiedContradict = linked.some((e) => e.stance === 'contradicting' && e.verified);

  if (hasSupport && hasContradict) {
    return 'uncertain';
  }
  if (verifiedContradict && !hasSupport) {
    return 'refuted';
  }
  if (verifiedSupport && !hasContradict) {
    return 'supported';
  }
  if (hasContradict && !hasSupport) {
    return 'uncertain';
  }
  return hypothesis.status;
}

export class DiscoveryEngine {
  private readonly store: DiscoveryStore;

  constructor(opts: DiscoveryEngineOptions = {}) {
    this.store = opts.store ?? new InMemoryDiscoveryStore();
  }

  private requireMission(id: string): DiscoveryMission {
    const mission = this.store.get(id);
    if (!mission) {
      throw new Error(`Discovery mission not found: ${id}`);
    }
    return mission;
  }

  createDiscoveryMission(input: CreateDiscoveryMissionInput): DiscoveryMission {
    const title = input.title?.trim();
    const prompt = input.prompt?.trim();
    if (!title) throw new Error('Discovery mission title is required');
    if (!prompt) throw new Error('Discovery mission prompt is required');

    const hypotheses: Hypothesis[] = (input.hypotheses ?? [])
      .map((entry): Hypothesis | null => {
        if (typeof entry === 'string') {
          const statement = entry.trim();
          if (!statement) return null;
          return {
            id: `hyp_${randomUUID().slice(0, 8)}`,
            statement,
            status: 'open',
            evidenceIds: []
          };
        }
        const statement = entry.statement?.trim();
        if (!statement) return null;
        return {
          id: `hyp_${randomUUID().slice(0, 8)}`,
          statement,
          status: entry.status ? HypothesisStatusSchema.parse(entry.status) : 'open',
          evidenceIds: []
        };
      })
      .filter((h): h is Hypothesis => h !== null);

    const ts = nowIso();
    const mission: DiscoveryMission = {
      id: `disc_${randomUUID().slice(0, 8)}`,
      title,
      prompt,
      stage: 'explore',
      status: 'active',
      hypotheses,
      evidence: [],
      docs: [],
      createdAt: ts,
      updatedAt: ts
    };

    this.store.save(mission);
    return structuredClone(mission);
  }

  listMissions(): DiscoveryMission[] {
    return this.store.list();
  }

  getMission(id: string): DiscoveryMission | null {
    return this.store.get(id) ?? null;
  }

  advanceStage(id: string, stage?: DiscoveryStage): DiscoveryMission {
    const mission = this.requireMission(id);

    if (stage !== undefined) {
      mission.stage = DiscoveryStageSchema.parse(stage);
    } else {
      const idx = DISCOVERY_STAGES.indexOf(mission.stage);
      if (idx < DISCOVERY_STAGES.length - 1) {
        mission.stage = DISCOVERY_STAGES[idx + 1];
      } else if (mission.status === 'active') {
        mission.status = 'completed';
      }
    }

    mission.updatedAt = nowIso();
    this.store.save(mission);
    return structuredClone(mission);
  }

  ingestKnowledgeDoc(missionId: string, input: IngestKnowledgeDocInput): {
    mission: DiscoveryMission;
    doc: KnowledgeDoc;
  } {
    const mission = this.requireMission(missionId);
    const title = input.title?.trim();
    if (!title) throw new Error('Knowledge document title is required');
    const kind = KnowledgeDocKindSchema.parse(input.kind);

    const doc: KnowledgeDoc = {
      id: `doc_${randomUUID().slice(0, 8)}`,
      title,
      kind,
      content: input.content ?? '',
      pathOrUrl: input.pathOrUrl?.trim() ?? '',
      tags: normalizeTags(input.tags),
      createdAt: nowIso()
    };

    mission.docs.push(doc);
    mission.updatedAt = doc.createdAt;
    this.store.save(mission);

    return {
      mission: structuredClone(mission),
      doc: structuredClone(doc)
    };
  }

  addEvidence(missionId: string, input: AddEvidenceInput): {
    mission: DiscoveryMission;
    evidence: EvidenceItem;
  } {
    const mission = this.requireMission(missionId);
    const claim = input.claim?.trim();
    const source = input.source?.trim();
    if (!claim) throw new Error('Evidence claim is required');
    if (!source) throw new Error('Evidence source is required');

    const stance = EvidenceStanceSchema.parse(input.stance);
    const confidence = clampConfidence(input.confidence);
    const tags = normalizeTags(input.tags);
    const createdAt = nowIso();

    const evidence: EvidenceItem = {
      id: `ev_${randomUUID().slice(0, 8)}`,
      missionId: mission.id,
      claim,
      source,
      confidence,
      stance,
      verified: Boolean(input.verified),
      tags,
      contradiction: stance === 'contradicting' || Boolean(input.contradictsIds?.length),
      contradictsIds: input.contradictsIds ? [...input.contradictsIds] : [],
      notes: input.notes?.trim() || undefined,
      createdAt
    };

    mission.evidence.push(evidence);

    // Link evidence to specified hypotheses
    if (Array.isArray(input.hypothesisIds) && input.hypothesisIds.length > 0) {
      const targetIds = new Set(input.hypothesisIds);
      for (const h of mission.hypotheses) {
        if (targetIds.has(h.id) && !h.evidenceIds.includes(evidence.id)) {
          h.evidenceIds.push(evidence.id);
        }
      }
    }

    recomputeContradictions(mission);

    // Update linked hypotheses status based on evidence
    for (const h of mission.hypotheses) {
      if (h.evidenceIds.includes(evidence.id)) {
        h.status = evaluateHypothesisStatus(h, mission);
      }
    }

    mission.updatedAt = createdAt;
    this.store.save(mission);

    const saved = mission.evidence.find((e) => e.id === evidence.id)!;
    return {
      mission: structuredClone(mission),
      evidence: structuredClone(saved)
    };
  }

  crossCheckEvidence(
    missionId: string,
    evidenceId: string,
    updates: CrossCheckEvidenceUpdates
  ): {
    mission: DiscoveryMission;
    evidence: EvidenceItem;
  } {
    const mission = this.requireMission(missionId);
    const item = mission.evidence.find((e) => e.id === evidenceId);
    if (!item) {
      throw new Error(`Evidence item not found: ${evidenceId}`);
    }

    if (updates.confidence !== undefined) {
      item.confidence = clampConfidence(updates.confidence);
    }
    if (updates.stance !== undefined) {
      item.stance = EvidenceStanceSchema.parse(updates.stance);
    }
    if (updates.verified !== undefined) {
      item.verified = Boolean(updates.verified);
    }
    if (updates.tags !== undefined) {
      item.tags = normalizeTags(updates.tags);
    }
    if (updates.notes !== undefined) {
      item.notes = updates.notes.trim() || undefined;
    }
    if (updates.contradictsIds !== undefined) {
      item.contradictsIds = [...updates.contradictsIds];
    }
    if (updates.contradiction !== undefined) {
      item.contradiction = Boolean(updates.contradiction);
    }

    recomputeContradictions(mission);

    // Explicitly update a hypothesis if requested, otherwise re-evaluate linked hypotheses
    if (updates.hypothesisId && updates.hypothesisStatus) {
      const hyp = mission.hypotheses.find((h) => h.id === updates.hypothesisId);
      if (hyp) {
        if (!hyp.evidenceIds.includes(item.id)) {
          hyp.evidenceIds.push(item.id);
        }
        hyp.status = HypothesisStatusSchema.parse(updates.hypothesisStatus);
      }
    } else if (updates.hypothesisStatus) {
      const status = HypothesisStatusSchema.parse(updates.hypothesisStatus);
      for (const h of mission.hypotheses) {
        if (h.evidenceIds.includes(item.id)) {
          h.status = status;
        }
      }
    } else {
      for (const h of mission.hypotheses) {
        if (h.evidenceIds.includes(item.id)) {
          h.status = evaluateHypothesisStatus(h, mission);
        }
      }
    }

    mission.updatedAt = nowIso();
    this.store.save(mission);

    const saved = mission.evidence.find((e) => e.id === evidenceId)!;
    return {
      mission: structuredClone(mission),
      evidence: structuredClone(saved)
    };
  }

  generateReport(missionId: string): {
    mission: DiscoveryMission;
    report: DiscoveryReport;
  } {
    const mission = this.requireMission(missionId);
    const supporting = mission.evidence.filter((e) => e.stance === 'supporting');
    const contradicting = mission.evidence.filter(
      (e) => e.stance === 'contradicting' || e.contradiction
    );
    const unverified = mission.evidence.filter((e) => !e.verified);

    const keyFindings: string[] = [];
    for (const h of mission.hypotheses) {
      if (h.status === 'supported') {
        keyFindings.push(`Hypothesis supported: ${h.statement}`);
      }
    }
    const sortedSupport = [...supporting].sort((a, b) => b.confidence - a.confidence);
    for (const ev of sortedSupport.slice(0, 8)) {
      const badge = ev.verified ? 'verified' : 'unverified';
      keyFindings.push(
        `[${Math.round(ev.confidence * 100)}% ${badge}] ${ev.claim} (source: ${ev.source})`
      );
    }
    if (keyFindings.length === 0 && mission.evidence.length > 0) {
      for (const ev of mission.evidence.slice(0, 5)) {
        keyFindings.push(
          `[${ev.stance}, ${Math.round(ev.confidence * 100)}%] ${ev.claim} (source: ${ev.source})`
        );
      }
    }

    const contradictions: string[] = [];
    for (const ev of contradicting) {
      const linkedConflict =
        ev.contradictsIds && ev.contradictsIds.length > 0
          ? ` (conflicts with: ${ev.contradictsIds.join(', ')})`
          : '';
      contradictions.push(
        `[${Math.round(ev.confidence * 100)}% ${ev.stance}] ${ev.claim} — source: ${ev.source}${linkedConflict}`
      );
    }
    for (const h of mission.hypotheses) {
      if (h.status === 'uncertain' || h.status === 'refuted') {
        contradictions.push(`Hypothesis ${h.status}: ${h.statement}`);
      }
    }

    const followUpQuestions: string[] = [];
    for (const h of mission.hypotheses) {
      if (h.status === 'open') {
        followUpQuestions.push(`What additional evidence confirms or refutes: "${h.statement}"?`);
      } else if (h.status === 'uncertain') {
        followUpQuestions.push(
          `How can we resolve conflicting evidence for: "${h.statement}"?`
        );
      }
    }
    if (unverified.length > 0) {
      followUpQuestions.push(
        `Which of the ${unverified.length} unverified evidence item(s) should be cross-checked against primary sources first?`
      );
    }
    if (contradicting.length > 0) {
      followUpQuestions.push(
        `Are the ${contradicting.length} contradiction(s) caused by scope differences, outdated sources, or a flawed assumption?`
      );
    }
    if (mission.docs.length === 0) {
      followUpQuestions.push(
        'Which local files, PDFs, or reference URLs should be ingested to ground the synthesis?'
      );
    }

    const recommendedNextSteps: string[] = [];
    if (unverified.length > 0) {
      recommendedNextSteps.push(
        `Cross-check and verify the remaining ${unverified.length} evidence item(s).`
      );
    }
    if (contradicting.length > 0) {
      recommendedNextSteps.push(
        'Run a targeted spike or critique pass to resolve flagged contradictions before committing to implementation.'
      );
    }
    if (mission.stage !== 'critique') {
      recommendedNextSteps.push(
        `Advance mission from "${mission.stage}" through remaining discovery stages to "critique".`
      );
    }
    recommendedNextSteps.push(
      'Hand off the finalized Discovery Report to the Software Company swarm to create an implementation spec mission.'
    );

    const summary = [
      `Discovery mission "${mission.title}" is at stage "${mission.stage}" (${mission.status}).`,
      `Reviewed ${mission.docs.length} knowledge doc(s), ${mission.evidence.length} evidence item(s) (${supporting.length} supporting, ${contradicting.length} contradicting/flagged), and ${mission.hypotheses.length} hypothesis/hypotheses.`
    ].join(' ');

    const generatedAt = nowIso();
    const lines: string[] = [
      `# Discovery Report: ${mission.title}`,
      '',
      `> **Generated:** ${generatedAt}  `,
      `> **Mission ID:** \`${mission.id}\`  `,
      `> **Stage:** \`${mission.stage}\` | **Status:** \`${mission.status}\``,
      '',
      '## Prompt',
      mission.prompt,
      '',
      '## Summary',
      summary,
      '',
      '## Key Findings',
      ...(keyFindings.length > 0
        ? keyFindings.map((f) => `- ${f}`)
        : ['- No key findings recorded yet.']),
      '',
      '## Contradictions',
      ...(contradictions.length > 0
        ? contradictions.map((c) => `- ⚠️ ${c}`)
        : ['- No contradictions detected.']),
      '',
      '## Follow-Up Questions',
      ...(followUpQuestions.length > 0
        ? followUpQuestions.map((q) => `- ❓ ${q}`)
        : ['- No open follow-up questions.']),
      '',
      '## Recommended Next Steps',
      ...recommendedNextSteps.map((s, i) => `${i + 1}. ${s}`)
    ];

    if (mission.docs.length > 0) {
      lines.push('', '## Ingested Knowledge Sources');
      for (const doc of mission.docs) {
        const loc = doc.pathOrUrl ? ` (${doc.pathOrUrl})` : '';
        lines.push(`- **${doc.title}** [${doc.kind}]${loc}`);
      }
    }

    const report: DiscoveryReport = {
      id: `rep_${randomUUID().slice(0, 8)}`,
      missionId: mission.id,
      title: `Discovery Report: ${mission.title}`,
      summary,
      keyFindings,
      contradictions,
      followUpQuestions,
      recommendedNextSteps,
      markdown: lines.join('\n'),
      generatedAt
    };

    mission.report = report;
    mission.updatedAt = generatedAt;
    this.store.save(mission);

    return {
      mission: structuredClone(mission),
      report: structuredClone(report)
    };
  }

  async handoffToSoftwareSwarm<TMission extends { id: string }>(
    missionId: string,
    createSwarmMissionFn: (input: HandoffSwarmMissionInput) => Promise<TMission> | TMission
  ): Promise<{
    mission: DiscoveryMission;
    handoffMissionId: string;
    swarmMission: TMission;
  }> {
    let mission = this.requireMission(missionId);
    if (!mission.report) {
      mission = this.generateReport(missionId).mission;
    }

    const report = mission.report!;
    const brief = [
      `Handoff from Discovery Engine mission \`${mission.id}\` (${mission.title}).`,
      '',
      report.markdown
    ].join('\n');

    const swarmMission = await createSwarmMissionFn({
      title: `Implement: ${mission.title}`,
      department: 'architecture',
      target: 'software-company',
      outputKind: 'spec_doc',
      brief,
      brainKeys: ['architecture']
    });

    mission.handoffMissionId = swarmMission.id;
    mission.status = 'handed_off';
    mission.updatedAt = nowIso();
    this.store.save(mission);

    return {
      mission: structuredClone(mission),
      handoffMissionId: swarmMission.id,
      swarmMission
    };
  }
}
