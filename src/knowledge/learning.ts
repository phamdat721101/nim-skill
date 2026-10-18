import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { buildCorpusStats, scoreBm25, tokenizeIdentifier } from '../search/bm25.js';
import { matchesGlob } from '../lessons/match.js';
import { estimateTokens } from '../tokens.js';
import { assertCitation, KnowledgeError, citationSchema, hash, recordBase, recordRefSchema, reusePayloadSchema, safeRelativePath, type Citation, type KnowledgeProposal, type KnowledgeRecord, type RecordRef } from './schema.js';
import { KnowledgeStore } from './store.js';
import { resolveReference } from './validation.js';
import { edgeBindingCurrent, recordVisible, payloadFits, requireCapability, type PayloadBudget } from './graph.js';
import { withDeadline } from './ingest.js';
import { writeProjection } from './retrieval.js';

type Lesson = Extract<KnowledgeRecord, { kind: 'lesson' }>;
type Applicability = 'applicable' | 'rejected' | 'uncertain';
const values = z.array(z.string().min(1).max(128)).max(20);
export const recallLessonsSchema = z.object({
  intent: z.string().trim().min(1).max(8000), action: z.string().min(1).max(128).optional(), tool: z.string().min(1).max(128).optional(),
  identifiers: values.default([]), errorCodes: values.default([]), paths: z.array(safeRelativePath).max(20).default([]), stack: values.default([]),
  environmentVersions: z.record(z.string().min(1).max(128), z.string().min(1).max(128)).default({}),
  assessments: z.array(z.object({ lesson: recordRefSchema, index: z.number().int().nonnegative(), result: z.enum(['pass', 'fail', 'unknown']), evidence: z.array(citationSchema).max(20) }).strict()).max(200).default([]),
  sequence: z.number().int().nonnegative().optional(), topK: z.number().int().min(1).max(20).optional(), budget: z.number().int().min(1).max(8000).optional(), includeProvisional: z.boolean().default(false),
}).strict();
export type RecallLessonsInput = z.input<typeof recallLessonsSchema>;
export function recallLessons(store: KnowledgeStore, input: RecallLessonsInput) {
  requireCapability(store, true);
  const parsed = recallLessonsSchema.safeParse(input);
  if (!parsed.success) throw new KnowledgeError('INVALID_INPUT', 'Invalid lesson recall request');
  const q = parsed.data, cfg = store.config.learning;
  if (!cfg) throw new KnowledgeError('CAPABILITY_UNAVAILABLE', 'Lesson learning is disabled');
  const snapshot = store.snapshot(q.sequence), lessons = snapshot.records.filter((r): r is Lesson => r.kind === 'lesson' && (r.status === 'active' || q.includeProvisional && r.status === 'provisional'));
  const seenAssessments = new Set<string>();
  for (const a of q.assessments) {
    const r = resolveReference(snapshot, a.lesson), key = `${a.lesson.versionHash}:${a.index}`;
    if (r.kind !== 'lesson' || a.index >= r.payload.preconditions.length || seenAssessments.has(key) || snapshot.records.find(c => c.id === r.id)?.versionHash !== r.versionHash) throw new KnowledgeError('INVALID_INPUT', 'Precondition assessment identity or index mismatch');
    seenAssessments.add(key);
    for (const c of a.evidence) {
      // The canonical validator is shared with ingestion and committed knowledge.
      const source = snapshot.history.find(r => r.id === c.sourceId && r.versionHash === c.sourceVersionHash);
      assertCitation(c, source, snapshot.sources.get(c.contentHash));
    }
  }
  const texts = lessons.map(r => tokenizeIdentifier([r.payload.statement, r.payload.failureClass, r.payload.trigger.tool ?? '', r.payload.trigger.action ?? '', ...r.payload.trigger.identifiers, ...r.payload.trigger.errorCodes, ...r.payload.trigger.pathGlobs].join(' ')));
  const stats = buildCorpusStats(texts), query = tokenizeIdentifier([q.intent, ...q.identifiers, ...q.errorCodes, ...q.paths, q.action ?? '', q.tool ?? ''].join(' '));
  const explicitMatch = (r: Lesson) => {
    const t = r.payload.trigger;
    return Boolean(t.tool && t.tool === q.tool || t.action && t.action === q.action || t.pathGlobs.some(pattern => q.paths.some(path => matchesGlob(path, pattern))) || t.errorCodes.some(code => q.errorCodes.includes(code)) || t.identifiers.some(id => q.identifiers.some(value => value.normalize('NFKC').toLowerCase() === id.normalize('NFKC').toLowerCase())));
  };
  const ranked = lessons.map((r, i) => ({ r, score: scoreBm25(query, texts[i]!, stats) })).filter(x => x.score > 0 || explicitMatch(x.r)).sort((a, b) => b.score - a.score || a.r.id.localeCompare(b.r.id));
  const result = { schemaVersion: 2 as const, snapshotSequence: snapshot.sequence, hits: [] as Array<{ ref: RecordRef; summary: string; score: number; citations: Citation[]; applicability: Applicability; reasons: string[]; conflictRefs: RecordRef[] }>, candidateCount: Math.min(200, ranked.length), omittedCount: 0, budget: { limit: q.budget ?? cfg.budget, used: 0, countingMode: 'estimated' as const } as PayloadBudget, warnings: [] as string[] };
  if (ranked.length > 200) result.warnings.push('Candidate cap may hide additional lessons');
  const current = new Map(snapshot.records.map(r => [r.id, r])), conflicts = new Map<string, RecordRef[]>(), hiddenConflicts = new Set<string>();
  for (const edge of snapshot.records) if (edge.kind === 'relationship' && edge.status === 'active' && edge.payload.relation === 'contradicts') {
    if (!edgeBindingCurrent(edge, current)) { if (!result.warnings.includes('Stale pinned contradiction omitted')) result.warnings.push('Stale pinned contradiction omitted'); continue; }
    for (const [from, to] of [[edge.payload.from, edge.payload.to], [edge.payload.to, edge.payload.from]]) {
      const other = current.get(to!);
      if (other && recordVisible(other, q.includeProvisional)) conflicts.set(from!, [...(conflicts.get(from!) ?? []), { id: other.id, versionHash: other.versionHash }]);
      else hiddenConflicts.add(from!);
    }
  }
  const topK = q.topK ?? cfg.topK;
  for (const { r, score } of ranked.slice(0, 200)) {
    const reasons: string[] = [], states: Applicability[] = [];
    const test = (name: string, required: string[], actual: string[], matcher = (a: string, b: string) => a === b) => {
      if (!required.length) return;
      const state = !actual.length ? 'uncertain' : required.some(want => actual.some(have => matcher(have, want))) ? 'applicable' : 'rejected';
      states.push(state); reasons.push(`${name}: ${state}`);
    };
    const t = r.payload.trigger;
    test('tool', t.tool ? [t.tool] : [], q.tool ? [q.tool] : []);
    test('action', t.action ? [t.action] : [], q.action ? [q.action] : []);
    test('identifier', t.identifiers.map(x => x.normalize('NFKC').toLowerCase()), q.identifiers.map(x => x.normalize('NFKC').toLowerCase()));
    test('error', t.errorCodes, q.errorCodes); test('path', t.pathGlobs, q.paths, matchesGlob); test('stack', r.payload.scope.stack, q.stack);
    for (const constraint of r.payload.scope.versionConstraints) {
      const [name, version] = constraint.split('='); const actual = q.environmentVersions[name!];
      const state = actual === undefined ? 'uncertain' : actual === version ? 'applicable' : 'rejected'; states.push(state); reasons.push(`version ${name}: ${state}`);
    }
    for (let index = 0; index < r.payload.preconditions.length; index++) {
      const a = q.assessments.find(a => a.lesson.id === r.id && a.lesson.versionHash === r.versionHash && a.index === index);
      const state = !a || !a.evidence.length || a.result === 'unknown' ? 'uncertain' : a.result === 'pass' ? 'applicable' : 'rejected';
      states.push(state); reasons.push(`precondition ${index}: ${state}`);
    }
    let applicability: Applicability = states.includes('rejected') ? 'rejected' : states.includes('uncertain') || !states.length ? 'uncertain' : 'applicable';
    if (r.status === 'provisional') { applicability = 'uncertain'; reasons.push('Provisional evidence; owner review required'); }
    if (applicability === 'rejected') continue;
    const visibleCounterexamples = r.payload.counterexamples.filter(ref => { const other = current.get(ref.id); if (other?.versionHash === ref.versionHash && recordVisible(other, q.includeProvisional)) return true; hiddenConflicts.add(r.id); return false; });
    const conflictRefs = [...new Map([...visibleCounterexamples, ...(conflicts.get(r.id) ?? [])].map(ref => [ref.versionHash, ref])).values()];
    if (conflictRefs.length || hiddenConflicts.has(r.id)) { applicability = 'uncertain'; reasons.push('Conflicting evidence requires inspection'); }
    if (hiddenConflicts.has(r.id) && !result.warnings.includes('Hidden conflicting evidence omitted')) result.warnings.push('Hidden conflicting evidence omitted');
    if (result.hits.length >= topK) continue;
    result.hits.push({ ref: { id: r.id, versionHash: r.versionHash }, summary: r.payload.statement.slice(0, 160), score, citations: r.provenance, applicability, reasons, conflictRefs });
    if (!payloadFits(result)) { result.hits.pop(); if (!result.warnings.includes('Lesson omitted by payload budget')) result.warnings.push('Lesson omitted by payload budget'); }
  }
  result.omittedCount = ranked.length - result.hits.length;
  if (!payloadFits(result)) throw new KnowledgeError('BUDGET_EXCEEDED', 'Lesson recall metadata exceeds budget');
  return result;
}

export const learnSchema = z.object({ sessionId: recordRefSchema.shape.id, taskId: z.string().min(1).optional(), sequence: z.number().int().nonnegative().optional(), budget: z.number().int().min(1).max(8000).default(2000), recipeVersion: z.string().min(1).max(128).default('lesson-v1') }).strict();
export type LearnInput = z.input<typeof learnSchema>;
export interface LearningPacket { snapshotSequence: number; episodeRefs: RecordRef[]; episodes: Array<{ ref: RecordRef; receiptHash: string; action: string; outcome: string; observations: string }>; omittedCount: number; estimatedTokens: number; }
export interface LessonHostCapabilities { synthesizeLessons?: (request: { packet: LearningPacket; snapshotSequence: number; recipeVersion: string; signal: AbortSignal }) => Promise<unknown>; }
export async function learn(store: KnowledgeStore, input: LearnInput, host: LessonHostCapabilities = {}, signal?: AbortSignal) {
  requireCapability(store, true);
  const parsed = learnSchema.safeParse(input);
  if (!parsed.success) throw new KnowledgeError('INVALID_INPUT', 'Invalid learning request');
  const q = parsed.data, snapshot = store.snapshot(q.sequence);
  const eligible = snapshot.records.filter(r => r.kind === 'episode' && r.status === 'active' && r.payload.sessionId === q.sessionId && (!q.taskId || r.payload.taskId === q.taskId));
  const packet: LearningPacket = { snapshotSequence: snapshot.sequence, episodeRefs: [], episodes: [], omittedCount: eligible.length, estimatedTokens: 0 };
  const packetSize = () => { for (let i = 0; i < 6; i++) { const size = estimateTokens(JSON.stringify(packet)); if (size === packet.estimatedTokens) break; packet.estimatedTokens = size; } return packet.estimatedTokens; };
  for (const r of [...eligible].reverse().slice(0, 20)) {
    if (r.kind !== 'episode') continue;
    const ref = { id: r.id, versionHash: r.versionHash };
    packet.episodes.push({ ref, receiptHash: snapshot.recordReceipts.get(r.versionHash)!, action: r.payload.action, outcome: r.payload.outcome, observations: r.payload.observations }); packet.episodeRefs.push(ref); packet.omittedCount--;
    if (packetSize() > q.budget) { packet.episodes.pop(); packet.episodeRefs.pop(); packet.omittedCount++; }
  }
  packetSize();
  if (packet.estimatedTokens > q.budget) throw new KnowledgeError('BUDGET_EXCEEDED', 'Learning packet metadata exceeds budget');
  const result = { status: 'NO_ELIGIBLE_EVIDENCE' as 'NO_ELIGIBLE_EVIDENCE' | 'HANDOFF_REQUIRED' | 'PROPOSED', snapshotSequence: snapshot.sequence, episodeRefs: packet.episodeRefs, packet, warnings: [] as string[], proposalId: undefined as string | undefined };
  if (!eligible.length) return result;
  if (!packet.episodes.length) throw new KnowledgeError('BUDGET_EXCEEDED', 'No complete episode fits the learning budget');
  const jobId = hash({ episodes: packet.episodeRefs.map(r => r.versionHash).sort(), recipe: q.recipeVersion }), jobPath = store.path('jobs', 'lesson-' + jobId + '.json');
  const saveCheckpoint = (proposalId: string) => { try { writeProjection(store, ['jobs', 'lesson-' + jobId + '.json'], JSON.stringify({ proposalId })); } catch { result.warnings.push('Lesson proposal saved; job checkpoint unavailable'); } };
  if (existsSync(jobPath)) {
    const saved = JSON.parse(readFileSync(jobPath, 'utf8')) as { proposalId: string };
    const candidate = store.readProposal(saved.proposalId);
    const proposal = candidate.expectedSequence === snapshot.sequence || snapshot.receipts.some(r => r.proposalHash === hash(candidate)) ? { proposalId: saved.proposalId } : store.propose({ ...candidate, expectedSequence: snapshot.sequence });
    saveCheckpoint(proposal.proposalId);
    result.status = 'PROPOSED'; result.proposalId = proposal.proposalId; return result;
  }
  if (!host.synthesizeLessons) { result.status = 'HANDOFF_REQUIRED'; result.warnings.push('graph:transport — host lesson synthesis is not configured'); return result; }
  let raw: unknown;
  try { raw = await withDeadline(s => host.synthesizeLessons!({ packet, snapshotSequence: snapshot.sequence, recipeVersion: q.recipeVersion, signal: s }), store.config.timeoutMs, signal); }
  catch (error) { if (error instanceof KnowledgeError && error.code === 'TIMEOUT') throw new KnowledgeError('TIMEOUT', 'graph:timeout — lesson synthesis exceeded deadline or was cancelled'); if (error instanceof KnowledgeError) throw error; throw new KnowledgeError('ADAPTER_FAILED', 'graph:transport — lesson synthesis failed'); }
  if (Buffer.byteLength(JSON.stringify(raw) ?? '') > store.config.maxSourceBytes) throw new KnowledgeError('INVALID_INPUT', 'Synthesis response exceeds byte limit');
  const candidate = store.parseProposal(raw);
  if (candidate.expectedSequence !== snapshot.sequence) throw new KnowledgeError('CONFLICT', 'Synthesis response changed its pinned snapshot');
  if (candidate.schemaVersion !== 2 || !candidate.records.some(r => r.kind === 'lesson') || candidate.records.some(r => r.kind !== 'lesson' && r.kind !== 'relationship' || r.status !== 'provisional' || r.approval) || candidate.records.some(r => r.kind === 'lesson' && r.payload.episodeRefs.some(ref => !packet.episodeRefs.some(p => p.id === ref.id && p.versionHash === ref.versionHash)))) throw new KnowledgeError('APPROVAL_REQUIRED', 'Synthesis must propose provisional lessons from the selected packet');
  const proposal = store.propose(candidate);
  saveCheckpoint(proposal.proposalId);
  result.status = 'PROPOSED'; result.proposalId = proposal.proposalId; return result;
}

export type ReuseOutcomeInput = z.input<typeof reusePayloadSchema>;
export function recordReuseOutcome(store: KnowledgeStore, input: ReuseOutcomeInput) {
  requireCapability(store, true);
  const p = reusePayloadSchema.safeParse(input);
  if (!p.success) throw new KnowledgeError('INVALID_INPUT', 'Invalid reuse outcome');
  const snapshot = store.snapshot(), id = 'reuse-' + hash(p.data.eventId).slice(0, 32), previous = snapshot.records.find(r => r.id === id);
  if (previous) {
    if (previous.kind !== 'reuse-outcome' || hash(previous.payload) !== hash(p.data)) throw new KnowledgeError('CONFLICT', 'Reuse event identity already has different evidence');
    return { committed: true as const, duplicate: true, receipt: snapshot.receipts.find(r => r.receiptHash === snapshot.recordReceipts.get(previous.versionHash))!, warnings: [] as string[] };
  }
  const record = { ...recordBase(store.config.projectId, id), schemaVersion: 2 as const, kind: 'reuse-outcome' as const, payload: p.data };
  const proposal: KnowledgeProposal = { schemaVersion: 2, projectId: store.config.projectId, expectedSequence: snapshot.sequence, idempotencyKey: id, sourceVersions: [], records: [record], sources: {}, coverage: [] };
  return store.commit(proposal);
}
