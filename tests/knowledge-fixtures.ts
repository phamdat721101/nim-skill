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
  return { schemaVersion: 1, projectId: 'test', expectedSequence: snapshot.sequence, idempotencyKey: hash(records), sourceVersions, records, sources: {}, coverage: sources.map(s => ({ sourceId: s.id, expectedUnits: s.kind === 'source' ? s.payload.unitCount : 0, coveredUnits: s.kind === 'source' ? s.payload.unitCount : 0, omittedUnits: 0 })) };
}
export async function seedKnowledge(text = 'Redis refresh uses atomic SETNX with a 120 second TTL.') {
  const { dir, h } = temporaryKnowledge();
  const file = join(dir, 'source.md'); writeFileSync(file, text);
  const packet = await h.ingest(file); h.commit(packet.proposal!);
  const citation: Citation = { sourceId: packet.manifest.id, sourceVersionHash: packet.manifest.versionHash, contentHash: hash(text), startLine: 1, endLine: text.split('\n').length, quoteHash: hash(text) };
  const fact = (id: string, statement = text, extra: Partial<ProposedRecord> = {}): ProposedRecord => ({ ...recordBase('test', id), kind: 'fact', provenance: [citation], payload: { statement, entities: [], claimType: 'observation', conflictsWith: [] }, ...extra } as ProposedRecord);
  return { dir, h, packet, citation, fact };
}
