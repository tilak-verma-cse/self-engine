import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalFsStore } from '@self-engine/storage';
import { DiscoveryEngine, HubServer, LocalBackend } from '../src/index.js';

function createTempDir(prefix = 'se-discovery-test-'): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('DiscoveryEngine service', () => {
  it('creates missions, lists them, and steps through the 4-stage pipeline', () => {
    const engine = new DiscoveryEngine();
    const mission = engine.createDiscoveryMission({
      title: 'Local-first sync engine',
      prompt: 'Evaluate CRDT vs OT for collaborative offline editing',
      hypotheses: ['CRDTs simplify offline merge conflicts']
    });

    expect(mission.id).toMatch(/^disc_/);
    expect(mission.stage).toBe('explore');
    expect(mission.status).toBe('active');
    expect(mission.hypotheses).toHaveLength(1);
    expect(mission.hypotheses[0].status).toBe('open');

    expect(engine.listMissions()).toHaveLength(1);
    expect(engine.getMission(mission.id)?.title).toBe('Local-first sync engine');

    const s1 = engine.advanceStage(mission.id);
    expect(s1.stage).toBe('cross_check');
    const s2 = engine.advanceStage(mission.id);
    expect(s2.stage).toBe('synthesize');
    const s3 = engine.advanceStage(mission.id);
    expect(s3.stage).toBe('critique');
    const s4 = engine.advanceStage(mission.id);
    expect(s4.stage).toBe('critique');
    expect(s4.status).toBe('completed');

    const jumped = engine.advanceStage(mission.id, 'explore');
    expect(jumped.stage).toBe('explore');
  });

  it('ingests knowledge docs of all supported kinds', () => {
    const engine = new DiscoveryEngine();
    const mission = engine.createDiscoveryMission({
      title: 'RAG retrieval quality',
      prompt: 'Compare hybrid BM25+vector vs dense-only retrieval'
    });

    const d1 = engine.ingestKnowledgeDoc(mission.id, {
      title: 'Benchmark notes',
      kind: 'note',
      content: 'BM25 improved recall@10 on exact IDs by 18%',
      tags: ['bm25', 'benchmark']
    });
    const d2 = engine.ingestKnowledgeDoc(mission.id, {
      title: 'Architecture spec',
      kind: 'file',
      pathOrUrl: 'docs/retrieval.md'
    });
    const d3 = engine.ingestKnowledgeDoc(mission.id, {
      title: 'Hybrid Search Paper',
      kind: 'pdf',
      pathOrUrl: '/papers/hybrid-search.pdf'
    });
    const d4 = engine.ingestKnowledgeDoc(mission.id, {
      title: 'Vendor guide',
      kind: 'url',
      pathOrUrl: 'https://example.com/hybrid-search'
    });

    expect(d1.doc.id).toMatch(/^doc_/);
    expect(d1.doc.tags).toEqual(['bm25', 'benchmark']);
    expect(d2.doc.kind).toBe('file');
    expect(d3.doc.kind).toBe('pdf');
    expect(d4.doc.kind).toBe('url');
    expect(engine.getMission(mission.id)?.docs).toHaveLength(4);
  });

  it('cross-checks evidence, detects contradictions, and updates hypothesis status', () => {
    const engine = new DiscoveryEngine();
    const mission = engine.createDiscoveryMission({
      title: 'SQLite concurrency',
      prompt: 'Can SQLite WAL handle 100 concurrent readers and 5 writers?',
      hypotheses: ['WAL mode handles our target read/write workload without lock errors']
    });
    const hypId = mission.hypotheses[0].id;

    const e1 = engine.addEvidence(mission.id, {
      claim: 'WAL supports concurrent readers with a single writer smoothly',
      source: 'sqlite.org/wal.html',
      confidence: 0.9,
      stance: 'supporting',
      verified: true,
      tags: ['wal', 'concurrency'],
      hypothesisIds: [hypId]
    });

    expect(e1.mission.hypotheses[0].status).toBe('supported');
    expect(e1.evidence.contradiction).toBe(false);

    const e2 = engine.addEvidence(mission.id, {
      claim: 'Heavy write bursts caused SQLITE_BUSY under default busy_timeout',
      source: 'internal-loadtest-03',
      confidence: 0.85,
      stance: 'contradicting',
      verified: false,
      tags: ['wal'],
      hypothesisIds: [hypId]
    });

    expect(e2.evidence.contradiction).toBe(true);
    expect(e2.evidence.contradictsIds).toContain(e1.evidence.id);
    const updatedE1 = e2.mission.evidence.find((e) => e.id === e1.evidence.id);
    expect(updatedE1?.contradiction).toBe(true);
    expect(updatedE1?.contradictsIds).toContain(e2.evidence.id);
    expect(e2.mission.hypotheses[0].status).toBe('uncertain');

    const checked = engine.crossCheckEvidence(mission.id, e2.evidence.id, {
      verified: true,
      confidence: 0.92,
      notes: 'Reproduced with 5s busy_timeout disabled',
      hypothesisId: hypId,
      hypothesisStatus: 'uncertain'
    });
    expect(checked.evidence.verified).toBe(true);
    expect(checked.evidence.confidence).toBe(0.92);
    expect(checked.mission.hypotheses[0].status).toBe('uncertain');
  });

  it('generates structured JSON + Markdown report and hands off to software swarm', async () => {
    const engine = new DiscoveryEngine();
    const mission = engine.createDiscoveryMission({
      title: 'Telemetry pipeline',
      prompt: 'Choose event ingestion format for worker heartbeats',
      hypotheses: ['JSON over WebSocket meets our latency budget']
    });
    const hypId = mission.hypotheses[0].id;

    engine.addEvidence(mission.id, {
      claim: 'p99 latency stays below 40ms with JSON heartbeats',
      source: 'bench-json',
      confidence: 0.88,
      stance: 'supporting',
      verified: true,
      tags: ['latency'],
      hypothesisIds: [hypId]
    });
    engine.addEvidence(mission.id, {
      claim: 'CPU spikes during 10k-worker reconnect storm',
      source: 'bench-storm',
      confidence: 0.72,
      stance: 'contradicting',
      verified: false,
      tags: ['latency'],
      hypothesisIds: [hypId]
    });

    const { report } = engine.generateReport(mission.id);
    expect(report.id).toMatch(/^rep_/);
    expect(report.keyFindings.length).toBeGreaterThan(0);
    expect(report.contradictions.length).toBeGreaterThan(0);
    expect(report.followUpQuestions.length).toBeGreaterThan(0);
    expect(report.recommendedNextSteps.length).toBeGreaterThan(0);
    expect(report.markdown).toContain('# Discovery Report: Telemetry pipeline');
    expect(report.markdown).toContain('## Contradictions');
    expect(report.markdown).toContain('## Follow-Up Questions');

    let receivedInput: Record<string, unknown> | null = null;
    const handoff = await engine.handoffToSoftwareSwarm(mission.id, async (input) => {
      receivedInput = input as unknown as Record<string, unknown>;
      return { id: 'task_swarm_42', ...input };
    });

    expect(receivedInput).not.toBeNull();
    expect(handoff.handoffMissionId).toBe('task_swarm_42');
    expect(handoff.mission.handoffMissionId).toBe('task_swarm_42');
    expect(handoff.mission.status).toBe('handed_off');
    expect(handoff.swarmMission.target).toBe('software-company');
  });
});

describe('Discovery HTTP routes on HubServer', () => {
  const cleanupDirs: string[] = [];
  const cleanupBackends: LocalBackend[] = [];
  const cleanupHubs: HubServer[] = [];

  afterEach(async () => {
    for (const hub of cleanupHubs.splice(0)) {
      await hub.stop();
    }
    for (const backend of cleanupBackends.splice(0)) {
      backend.close();
    }
    for (const dir of cleanupDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function startHub(): Promise<HubServer> {
    const dir = createTempDir();
    cleanupDirs.push(dir);
    const backend = new LocalBackend(path.join(dir, 'hub.sqlite'));
    cleanupBackends.push(backend);
    const blobStore = new LocalFsStore(path.join(dir, 'blobs'));
    const hub = new HubServer({ backend, blobStore, port: 0, requireAuth: false });
    await hub.start();
    cleanupHubs.push(hub);
    return hub;
  }

  it('supports the full /api/discovery/* lifecycle including handoff', async () => {
    const hub = await startHub();
    const base = hub.url;

    const createRes = await fetch(`${base}/api/discovery/missions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Caching strategy',
        prompt: 'Evaluate in-memory LRU vs Redis for dashboard snapshots',
        hypotheses: ['LRU covers single-node deployments cleanly']
      })
    });
    expect(createRes.status).toBe(201);
    const { mission } = (await createRes.json()) as {
      mission: { id: string; hypotheses: Array<{ id: string }> };
    };
    const hypId = mission.hypotheses[0].id;

    const listRes = await fetch(`${base}/api/discovery/missions`);
    expect(listRes.status).toBe(200);
    const listData = (await listRes.json()) as { missions: Array<{ id: string }> };
    expect(listData.missions.some((m) => m.id === mission.id)).toBe(true);

    const getRes = await fetch(`${base}/api/discovery/missions/${mission.id}`);
    expect(getRes.status).toBe(200);

    const stageRes = await fetch(`${base}/api/discovery/missions/${mission.id}/stage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    expect(stageRes.status).toBe(200);
    const stageData = (await stageRes.json()) as { mission: { stage: string } };
    expect(stageData.mission.stage).toBe('cross_check');

    const docRes = await fetch(`${base}/api/discovery/missions/${mission.id}/docs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'LRU benchmark',
        kind: 'note',
        content: 'Hit rate 94% on 10k requests'
      })
    });
    expect(docRes.status).toBe(201);

    const evRes = await fetch(`${base}/api/discovery/missions/${mission.id}/evidence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        claim: '94% cache hit rate on single node',
        source: 'lru-bench',
        confidence: 0.9,
        stance: 'supporting',
        verified: false,
        hypothesisIds: [hypId]
      })
    });
    expect(evRes.status).toBe(201);
    const evData = (await evRes.json()) as { evidence: { id: string } };

    const patchRes = await fetch(
      `${base}/api/discovery/missions/${mission.id}/evidence/${evData.evidence.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ verified: true, confidence: 0.95 })
      }
    );
    expect(patchRes.status).toBe(200);
    const patchData = (await patchRes.json()) as {
      evidence: { verified: boolean; confidence: number };
      mission: { hypotheses: Array<{ status: string }> };
    };
    expect(patchData.evidence.verified).toBe(true);
    expect(patchData.mission.hypotheses[0].status).toBe('supported');

    const repRes = await fetch(`${base}/api/discovery/missions/${mission.id}/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    expect(repRes.status).toBe(200);
    const repData = (await repRes.json()) as { report: { markdown: string } };
    expect(repData.report.markdown).toContain('Caching strategy');

    const handoffRes = await fetch(`${base}/api/discovery/missions/${mission.id}/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    expect(handoffRes.status).toBe(200);
    const handoffData = (await handoffRes.json()) as {
      handoffMissionId: string;
      mission: { status: string; handoffMissionId: string };
      swarmMission: { id: string; department: string; outputKind: string };
    };
    expect(handoffData.mission.status).toBe('handed_off');
    expect(handoffData.handoffMissionId).toBe(handoffData.swarmMission.id);
    expect(handoffData.swarmMission.department).toBe('architecture');
    expect(handoffData.swarmMission.outputKind).toBe('spec_doc');

    const tasksRes = await fetch(`${base}/api/tasks`);
    const tasksData = (await tasksRes.json()) as { tasks: Array<{ id: string }> };
    expect(tasksData.tasks.some((t) => t.id === handoffData.handoffMissionId)).toBe(true);
  });
});
