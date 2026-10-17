import { existsSync, readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { hash, KnowledgeError, recordBase, type KnowledgeProposal, type ProposedRecord } from './schema.js';
import { assertSafeText, KnowledgeStore, type CommitResult } from './store.js';
import { writeProjection, skillHeader } from './retrieval.js';
import { ingestSource, type IngestOptions } from './ingest.js';
import { estimateTokens } from '../tokens.js';

export type EpisodeInput = Extract<ProposedRecord, { kind: 'episode' }>['payload'];
export function recordEpisode(store: KnowledgeStore, input: EpisodeInput): CommitResult {
  assertSafeText(JSON.stringify(input));
  const id = 'ep-' + hash({ session: input.sessionId, turn: input.turnId }).slice(0, 32);
  const snapshot = store.snapshot();
  const previous = snapshot.records.find(r => r.id === id);
  if (previous?.kind === 'episode') {
    if (hash(previous.payload) !== hash(input)) throw new KnowledgeError('CONFLICT', 'Turn identity already used for different evidence');
    const receiptHash = snapshot.recordReceipts.get(previous.versionHash)!;
    return { committed: true, duplicate: true, receipt: snapshot.receipts.find(r => r.receiptHash === receiptHash)!, warnings: [] };
  }
  const record: ProposedRecord = { ...recordBase(store.config.projectId, id), kind: 'episode', payload: input };
  return store.commit({ schemaVersion: 1, projectId: store.config.projectId, expectedSequence: snapshot.sequence, idempotencyKey: id, sourceVersions: [], records: [record], coverage: [], sources: {} });
}

export function reflectionPacket(store: KnowledgeStore, sessionId: string, budget = 2000) {
  if (!Number.isInteger(budget) || budget < 1) throw new KnowledgeError('INVALID_INPUT', 'Invalid reflection budget');
  const snapshot = store.snapshot(), episodes = snapshot.records.filter(r => r.kind === 'episode' && r.payload.sessionId === sessionId);
  const selected: Array<{ id: string; receiptHash: string; action: string; outcome: string; observations: string }> = [];
  let used = 0;
  for (const e of [...episodes].reverse()) {
    if (e.kind !== 'episode') continue;
    const item = { id: e.id, receiptHash: snapshot.recordReceipts.get(e.versionHash)!, action: e.payload.action, outcome: e.payload.outcome, observations: e.payload.observations };
    const cost = estimateTokens(JSON.stringify(item)); if (used + cost > budget) continue;
    selected.push(item); used += cost;
  }
  return { snapshotSequence: snapshot.sequence, episodes: selected, omittedCount: episodes.length - selected.length, estimatedTokens: used, candidateSchema: 'knowledge-proposal-v1' };
}

export function consolidateMemory(store: KnowledgeStore, sessionId: string, synthesis?: unknown): { status: 'DRAFTED' | 'PROPOSED' | 'NO_ELIGIBLE_TRAJECTORY'; proposalId?: string; failures: string[]; snapshotSequence: number } {
  const snapshot = store.snapshot();
  const episodes = snapshot.records.filter(r => r.kind === 'episode' && r.status === 'active' && r.payload.sessionId === sessionId);
  const failures = episodes.filter(r => r.kind === 'episode' && r.payload.outcome !== 'SUCCESS').slice(-20).map(r => r.id);
  if (synthesis !== undefined) {
    if (!episodes.length) throw new KnowledgeError('INVALID_INPUT', 'Synthesis requires a committed session trajectory');
    const candidate = store.parseProposal(synthesis);
    if (candidate.records.some(r => r.kind === 'procedure' || r.kind === 'episode' || r.kind === 'fact' && r.status !== 'provisional')) throw new KnowledgeError('APPROVAL_REQUIRED', 'Consolidated facts and corrections must remain provisional');
    const result = store.propose(candidate);
    writeProjection(store, ['jobs', 'synthesis-' + hash({ sessionId, proposalId: result.proposalId }) + '.json'], JSON.stringify({ proposalId: result.proposalId, sequence: snapshot.sequence, episodeIds: episodes.map(e => e.id) }));
    return { status: 'PROPOSED', proposalId: result.proposalId, failures, snapshotSequence: snapshot.sequence };
  }
  const last = episodes.at(-1);
  if (last?.kind !== 'episode') return { status: 'NO_ELIGIBLE_TRAJECTORY', failures, snapshotSequence: snapshot.sequence };
  const trajectory: typeof episodes = [];
  for (const e of [...episodes].reverse()) {
    if (e.kind !== 'episode' || e.payload.taskId !== last.payload.taskId || e.payload.outcome !== 'SUCCESS') break;
    trajectory.unshift(e);
  }
  if (trajectory.length < 5 || !last.payload.verified || !last.payload.verification?.checks.every(c => c.pass)) return { status: 'NO_ELIGIBLE_TRAJECTORY', failures, snapshotSequence: snapshot.sequence };
  const trajectoryHash = hash(trajectory.map(e => e.versionHash));
  const checkpoint = store.path('jobs', trajectoryHash + '.json');
  if (existsSync(checkpoint)) {
    const saved = JSON.parse(readFileSync(checkpoint, 'utf8')) as { proposalId: string };
    const previous = store.readProposal(saved.proposalId);
    if (previous.expectedSequence === snapshot.sequence || previous.records.every(r => snapshot.records.some(stored => stored.id === r.id))) return { status: 'DRAFTED', proposalId: saved.proposalId, failures, snapshotSequence: snapshot.sequence };
    const refreshed = store.propose({ ...previous, expectedSequence: snapshot.sequence });
    writeProjection(store, ['jobs', trajectoryHash + '.json'], JSON.stringify({ proposalId: refreshed.proposalId, sequence: snapshot.sequence }));
    return { status: 'DRAFTED', proposalId: refreshed.proposalId, failures, snapshotSequence: snapshot.sequence };
  }
  const id = 'skill-' + trajectoryHash.slice(0, 24);
  const record: ProposedRecord = { ...recordBase(store.config.projectId, id), status: 'draft', kind: 'procedure', origin: { actor: 'consolidator', producer: 'nim-skill', recipe: 'trajectory-draft-v1' }, payload: {
    name: id, description: 'Review this successful task trajectory before reuse.', triggers: ['Explicitly approved task replay'], parameters: {},
    steps: trajectory.map(e => e.kind === 'episode' ? e.payload.action : ''), preconditions: ['Replace task-specific values with reviewed parameters'],
    expectedOutputs: ['Task verification checks pass'], failureHandling: ['Stop on failure and inspect original episode evidence'], episodeIds: trajectory.map(e => e.id), evidence: [snapshot.recordReceipts.get(last.versionHash)!],
  } };
  skillHeader({ ...record, versionHash: hash(record) });
  const proposal: KnowledgeProposal = { schemaVersion: 1, projectId: store.config.projectId, idempotencyKey: 'consolidate-' + trajectoryHash, expectedSequence: snapshot.sequence, sourceVersions: [], records: [record], sources: {}, coverage: [] };
  const result = store.propose(proposal);
  writeProjection(store, ['jobs', trajectoryHash + '.json'], JSON.stringify({ proposalId: result.proposalId, sequence: snapshot.sequence }));
  return { status: 'DRAFTED', proposalId: result.proposalId, failures, snapshotSequence: snapshot.sequence };
}

/** Import existing incident logs as observations, never as approved instructions. */
export async function importMemoryLog(store: KnowledgeStore, path: string, options: IngestOptions = {}): Promise<CommitResult | { unchanged: true }> {
  const packet = await ingestSource(store, path, options);
  if (!packet.proposal) return { unchanged: true };
  return store.commit(packet.proposal);
}

/** Hand-edited generated Markdown becomes a provisional candidate with source evidence. */
export async function importMemoryEdit(store: KnowledgeStore, path: string): Promise<{ proposalId: string }> {
  if (!['.md', '.txt'].includes(extname(path))) throw new KnowledgeError('INVALID_INPUT', 'Edited view must be Markdown or text');
  const packet = await ingestSource(store, resolve(path));
  if (!packet.proposal) throw new KnowledgeError('CONFLICT', 'Edited view has no new content');
  const content = Object.values(packet.proposal.sources)[0]!;
  if (estimateTokens(content) > 2000) throw new KnowledgeError('BUDGET_EXCEEDED', 'Select a smaller edited view to propose');
  const citation = { sourceId: packet.manifest.id, sourceVersionHash: packet.manifest.versionHash, contentHash: hash(content), startLine: 1, endLine: content.split('\n').length, quoteHash: hash(content) };
  const record: ProposedRecord = { ...recordBase(store.config.projectId, 'edit-' + hash(content).slice(0, 32)), status: 'provisional', kind: 'fact', provenance: [citation], payload: { statement: content, claimType: 'inference', entities: [], conflictsWith: [] } };
  const { proposalId } = store.propose({ ...packet.proposal, idempotencyKey: 'edit-' + hash(packet.proposal), records: [...packet.proposal.records, record] });
  return { proposalId };
}
