import { afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKnowledgeHelper, hash, recordBase, type KnowledgeHelper, type KnowledgeProposal, type ProposedRecord, type Citation } from '../src/knowledge/index.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
export function temporaryKnowledge(options: Parameters<typeof createKnowledgeHelper>[0] = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nim-knowledge-')); dirs.push(dir);
  return { dir, h: createKnowledgeHelper({ root: join(dir, '.nim-memory'), projectId: 'test', ...options }) };
}
export function proposalFor(h: KnowledgeHelper, records: ProposedRecord[]): KnowledgeProposal {
  const snapshot = h.store.snapshot(), sourceVersions = [...new Set(records.flatMap(r => r.provenance.map(c => c.sourceVersionHash)))];
  const sources = sourceVersions.map(v => snapshot.history.find(r => r.versionHash === v)!);
  return { schemaVersion: records.some(r => r.schemaVersion === 2) ? 2 : 1, projectId: 'test', expectedSequence: snapshot.sequence, idempotencyKey: hash(records), sourceVersions, records, sources: {}, coverage: sources.map(s => ({ sourceId: s.id, expectedUnits: s.kind === 'source' ? s.payload.unitCount : 0, coveredUnits: s.kind === 'source' ? s.payload.unitCount : 0, omittedUnits: 0 })) };
}

export async function seedGraphKnowledge() {
  const seeded = await seedKnowledge('ERR_GRAPH_VERSION: hydrateRecords must pin the graph snapshot.\nA fresh verification confirms that a pinned snapshot preserves exact evidence.');
  const h = createKnowledgeHelper({ ...seeded.h.store.config, graph: {}, learning: {} });
  h.recordEpisode({ sessionId: 'learning-session', taskId: 'graph-task', turnId: 'failure', action: 'hydrateRecords', tool: 'memory', outcome: 'FAILURE', observations: 'ERR_GRAPH_VERSION while reading current graph revision', evidence: [], verified: false });
  const verified = h.recordEpisode({ sessionId: 'learning-session', taskId: 'graph-task', turnId: 'fix', action: 'hydrateRecords', tool: 'memory', outcome: 'SUCCESS', observations: 'Pinned snapshot preserved the citation', evidence: [], verified: true, verification: { source: 'host', checks: [{ strategy: 'exact-version', pass: true }] } });
  const failure = h.store.snapshot().records.find(r => r.kind === 'episode' && r.payload.outcome === 'FAILURE')!;
  const success = h.store.snapshot().records.find(r => r.kind === 'episode' && r.payload.outcome === 'SUCCESS')!;
  const ref = (r: { id: string; versionHash: string }) => ({ id: r.id, versionHash: r.versionHash });
  const lesson = (id = 'lesson-graph'): Extract<ProposedRecord, { kind: 'lesson' }> => ({
    ...recordBase('test', id), schemaVersion: 2, kind: 'lesson', status: 'provisional', provenance: [seeded.citation],
    payload: { statement: 'ERR_GRAPH_VERSION: pin the graph snapshot before hydrateRecords.', claimType: 'inference', failureClass: 'version-mismatch', trigger: { identifiers: ['hydrateRecords'], errorCodes: ['ERR_GRAPH_VERSION'], pathGlobs: [], tool: 'memory' }, scope: { projectId: 'test', stack: ['typescript'], versionConstraints: ['node=20'] }, preconditions: [], counterexamples: [], episodeRefs: [ref(failure)], verificationRefs: [{ episode: ref(success), receiptHash: verified.receipt.receiptHash }] },
  });
  return { ...seeded, h, failure, success, lesson, ref };
}
export async function seedKnowledge(text = 'Redis refresh uses atomic SETNX with a 120 second TTL.') {
  const { dir, h } = temporaryKnowledge();
  const file = join(dir, 'source.md'); writeFileSync(file, text);
  const packet = await h.ingest(file); h.commit(packet.proposal!);
  const citation: Citation = { sourceId: packet.manifest.id, sourceVersionHash: packet.manifest.versionHash, contentHash: hash(text), startLine: 1, endLine: text.split('\n').length, quoteHash: hash(text) };
  const fact = (id: string, statement = text, extra: Partial<ProposedRecord> = {}): ProposedRecord => ({ ...recordBase('test', id), kind: 'fact', provenance: [citation], payload: { statement, entities: [], claimType: 'observation', conflictsWith: [] }, ...extra } as ProposedRecord);
  return { dir, h, packet, citation, fact };
}
