import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { estimateTokens } from '../tokens.js';
import { hash, KnowledgeError, recordRefSchema, type KnowledgeRecord, type RecordRef } from './schema.js';
import { KnowledgeStore, type KnowledgeSnapshot } from './store.js';
import { writeProjection } from './retrieval.js';
import { resolveReference } from './validation.js';
import { xmlEscape } from './context.js';

export const GRAPH_SEAMS = { transport: 'graph:transport', timeout: 'graph:timeout', state: 'graph:state', boundary: 'graph:boundary', publication: 'graph:publication' } as const;
const bounded = (min: number, max: number) => z.number().int().min(min).max(max);
const relation = z.enum(['supports', 'contradicts', 'supersedes', 'related']);
export const graphQuerySchema = z.object({
  origins: z.array(recordRefSchema.shape.id).min(1).max(10), sequence: z.number().int().nonnegative().optional(),
  relations: z.array(relation).min(1).max(4).default(['supports', 'contradicts', 'supersedes', 'related']),
  direction: z.enum(['outgoing', 'incoming', 'both']).default('outgoing'),
  maxDepth: bounded(0, 3).optional(), maxNodes: bounded(1, 100).optional(), maxEdges: bounded(1, 500).optional(), budget: bounded(1, 8000).optional(),
  includeProvisional: z.boolean().default(false),
}).strict();
export type GraphQueryInput = z.input<typeof graphQuerySchema>;
export type RecordHeader = Pick<KnowledgeRecord, 'id' | 'versionHash' | 'kind' | 'status'> & { summary: string; citations: KnowledgeRecord['provenance'] };
export interface PayloadBudget { limit: number; used: number; countingMode: 'estimated'; }
export function payloadFits(result: { budget: PayloadBudget }, xml?: string): boolean {
  for (let i = 0; i < 6; i++) { const size = estimateTokens(JSON.stringify(result)) + (xml ? estimateTokens(xml) : 0); if (size === result.budget.used) break; result.budget.used = size; }
  return result.budget.used <= result.budget.limit;
}
export function requireCapability(store: KnowledgeStore, learning = false): void {
  if (!store.config.graph || !store.config.graph.enabled || learning && (!store.config.learning || !store.config.learning.enabled)) throw new KnowledgeError('CAPABILITY_UNAVAILABLE', learning ? 'Lesson learning is disabled' : 'Graph memory is disabled');
}
export function recordHeader(record: KnowledgeRecord): RecordHeader {
  let summary: string;
  switch (record.kind) {
    case 'fact': case 'lesson': summary = record.payload.statement; break;
    case 'source': summary = record.payload.locator; break;
    case 'episode': summary = record.payload.action + ': ' + record.payload.outcome; break;
    case 'procedure': summary = record.payload.description; break;
    case 'reuse-outcome': summary = record.payload.reason; break;
    case 'relationship': summary = record.payload.relation; break;
  }
  return { id: record.id, versionHash: record.versionHash, kind: record.kind, status: record.status, summary: summary.slice(0, 160), citations: record.provenance };
}
export function recordVisible(record: KnowledgeRecord, provisional: boolean): boolean { return record.status === 'active' || provisional && record.status === 'provisional'; }
type EdgeRecord = Extract<KnowledgeRecord, { kind: 'relationship' }>;
export function edgeBindingCurrent(edge: EdgeRecord, current: Map<string, KnowledgeRecord>): boolean {
  return edge.schemaVersion !== 2 || current.get(edge.payload.from)?.versionHash === edge.payload.fromVersionHash && current.get(edge.payload.to)?.versionHash === edge.payload.toVersionHash;
}

/** Projections are disposable. Compare with canonical edge versions before using one. */
function adjacency(store: KnowledgeStore, snapshot: KnowledgeSnapshot, warnings: string[]): Map<string, EdgeRecord[]> {
  const edges = snapshot.records.filter((r): r is EdgeRecord => r.kind === 'relationship' && r.status === 'active').sort((a, b) => a.id.localeCompare(b.id));
  const expected = { format: 2, projectId: store.config.projectId, sequence: snapshot.sequence, receiptHash: snapshot.receipts.at(-1)?.receiptHash ?? null, edges: edges.map(e => ({ id: e.id, versionHash: e.versionHash })) };
  let valid = false;
  try { const file = store.path('index', 'adjacency-v2.json'); if (existsSync(file)) { const cached = JSON.parse(readFileSync(file, 'utf8')); valid = cached.hash === hash(expected) && hash(cached.payload) === hash(expected); if (!valid) warnings.push('graph:publication — stale or damaged graph index rebuilt from canonical records'); } } catch { warnings.push('graph:publication — graph index unreadable; canonical records used'); }
  if (!valid) try { writeProjection(store, ['index', 'adjacency-v2.json'], JSON.stringify({ hash: hash(expected), payload: expected })); } catch { warnings.push('Graph index unavailable; canonical records used'); }
  const out = new Map<string, EdgeRecord[]>();
  for (const edge of edges) for (const id of new Set([edge.payload.from, edge.payload.to])) { const list = out.get(id) ?? []; list.push(edge); out.set(id, list); }
  return out;
}
export interface GraphResult {
  schemaVersion: 2; snapshotSequence: number; nodes: RecordHeader[];
  edges: Array<{ id: string; versionHash: string; from: string; to: string; relation: z.infer<typeof relation>; binding: 'version' | 'snapshot' }>;
  paths: Array<{ origin: string; target: string; edgeIds: string[] }>;
  inspectedEdges: number; truncated: boolean; truncationReasons: string[]; budget: PayloadBudget; warnings: string[];
}
export function graphQuery(store: KnowledgeStore, input: GraphQueryInput): GraphResult {
  requireCapability(store);
  const p = graphQuerySchema.safeParse(input);
  if (!p.success) throw new KnowledgeError('INVALID_INPUT', 'Invalid graph query bounds');
  const cfg = store.config.graph;
  if (!cfg) throw new KnowledgeError('CAPABILITY_UNAVAILABLE', 'Graph memory is disabled');
  const q = p.data, snapshot = store.snapshot(q.sequence), current = new Map(snapshot.records.map(r => [r.id, r]));
  const maxDepth = q.maxDepth ?? cfg.maxDepth, maxNodes = q.maxNodes ?? cfg.maxNodes, maxEdges = q.maxEdges ?? cfg.maxEdges;
  const result: GraphResult = { schemaVersion: 2, snapshotSequence: snapshot.sequence, nodes: [], edges: [], paths: [], inspectedEdges: 0, truncated: false, truncationReasons: [], budget: { limit: q.budget ?? cfg.budget, used: 0, countingMode: 'estimated' }, warnings: [] };
  const stop = (reason: string) => { result.truncated = true; if (!result.truncationReasons.includes(reason)) result.truncationReasons.push(reason); };
  const warning = (text: string) => { if (!result.warnings.includes(text)) result.warnings.push(text); };
  if (!payloadFits(result)) throw new KnowledgeError('BUDGET_EXCEEDED', 'Graph metadata exceeds payload budget');
  const adj = adjacency(store, snapshot, result.warnings), visited = new Set<string>();
  const queue: Array<{ id: string; depth: number; origin: string; edgeIds: string[] }> = [];
  const origins = [...new Set(q.origins)].sort();
  for (const id of origins) if (!current.has(id) || !recordVisible(current.get(id)!, q.includeProvisional)) throw new KnowledgeError('NOT_FOUND', 'Visible graph origin not found');
  for (const id of origins) {
    const record = current.get(id);
    if (!record || !recordVisible(record, q.includeProvisional)) throw new KnowledgeError('NOT_FOUND', 'Visible graph origin not found');
    if (visited.size >= maxNodes) { stop('nodes'); break; }
    result.nodes.push(recordHeader(record));
    if (!payloadFits(result)) { result.nodes.pop(); stop('budget'); break; }
    visited.add(id); queue.push({ id, origin: id, depth: 0, edgeIds: [] });
  }
  let halt = false;
  for (let i = 0; i < queue.length && !halt; i++) {
    const item = queue[i]!;
    for (const edge of adj.get(item.id) ?? []) {
      if (result.inspectedEdges >= maxEdges) { stop('edges'); halt = true; break; }
      result.inspectedEdges++;
      const e = edge.payload;
      if (!q.relations.includes(e.relation) || q.direction === 'outgoing' && e.from !== item.id || q.direction === 'incoming' && e.to !== item.id) continue;
      const targetId = e.from === item.id ? e.to : e.from, target = current.get(targetId);
      if (!target || !recordVisible(target, q.includeProvisional)) { warning('Hidden graph neighbor or contradictory evidence omitted'); continue; }
      if (!edgeBindingCurrent(edge, current)) { warning('Stale pinned relationship omitted; query its earlier snapshot'); continue; }
      if (item.depth >= maxDepth) { if (!visited.has(targetId)) stop('depth'); continue; }
      if (result.edges.some(r => r.id === edge.id)) continue;
      const isNew = !visited.has(targetId);
      if (isNew && visited.size >= maxNodes) { stop('nodes'); continue; }
      const path = { origin: item.origin, target: targetId, edgeIds: [...item.edgeIds, edge.id] };
      if (isNew) { result.nodes.push(recordHeader(target)); result.paths.push(path); }
      result.edges.push({ id: edge.id, versionHash: edge.versionHash, from: e.from, to: e.to, relation: e.relation, binding: edge.schemaVersion === 2 ? 'version' : 'snapshot' });
      if (!payloadFits(result)) { result.edges.pop(); if (isNew) { result.nodes.pop(); result.paths.pop(); } stop('budget'); halt = true; break; }
      if (isNew) { visited.add(targetId); queue.push({ id: targetId, depth: item.depth + 1, origin: item.origin, edgeIds: path.edgeIds }); }
    }
  }
  // Late diagnostic/counter growth must not leave paths referring to dropped nodes.
  while (!payloadFits(result) && result.nodes.length) {
    stop('budget'); const removed = result.nodes.pop()!;
    result.edges = result.edges.filter(e => e.from !== removed.id && e.to !== removed.id);
    result.paths = result.paths.filter(p => p.target !== removed.id);
  }
  if (!payloadFits(result)) throw new KnowledgeError('BUDGET_EXCEEDED', 'Graph diagnostics exceed payload budget');
  return result;
}

export const hydrateRecordsSchema = z.object({ refs: z.array(recordRefSchema).min(1).max(10), sequence: z.number().int().nonnegative().optional(), budget: bounded(1, 8000).default(2000), format: z.enum(['json', 'xml']).default('json'), includeProvisional: z.boolean().default(false) }).strict();
export type HydrateRecordsInput = z.input<typeof hydrateRecordsSchema>;
export function hydrateRecords(store: KnowledgeStore, input: HydrateRecordsInput) {
  requireCapability(store);
  const parsed = hydrateRecordsSchema.safeParse(input);
  if (!parsed.success) throw new KnowledgeError('INVALID_INPUT', 'Invalid record hydration request');
  const q = parsed.data, snapshot = store.snapshot(q.sequence);
  const result = { schemaVersion: 2 as const, snapshotSequence: snapshot.sequence, slices: [] as Array<RecordHeader & { ref: RecordRef; body: unknown }>, omittedRefs: [] as RecordRef[], budget: { limit: q.budget, used: 0, countingMode: 'estimated' as const }, warnings: [] as string[], ...(q.format === 'xml' ? { xml: '<memory_context></memory_context>' } : {}) };
  const render = () => '<memory_context>' + result.slices.map(s => `<memory id="${xmlEscape(s.id)}" version="${s.versionHash}" status="${s.status}">${xmlEscape(typeof s.body === 'string' ? s.body : JSON.stringify(s.body))}${s.citations.map(c => `<cite source="${xmlEscape(c.sourceId)}" version="${c.sourceVersionHash}" lines="${c.startLine}-${c.endLine}" hash="${c.quoteHash}"/>`).join('')}</memory>`).join('') + '</memory_context>';
  for (const ref of q.refs) {
    const record = resolveReference(snapshot, ref);
    if (!recordVisible(record, q.includeProvisional)) { result.omittedRefs.push(ref); continue; }
    const body = record.kind === 'source' ? snapshot.sources.get(record.payload.contentHash)! : record.kind === 'procedure' ? { id: record.id, name: record.payload.name, description: record.payload.description } : record.payload;
    const citations = record.kind === 'source' ? [{ sourceId: record.id, sourceVersionHash: record.versionHash, contentHash: record.payload.contentHash, startLine: 1, endLine: String(body).split('\n').length, quoteHash: hash(String(body)) }] : record.provenance;
    result.slices.push({ ...recordHeader(record), citations, ref, body });
    if (q.format === 'xml') result.xml = render();
    if (!payloadFits(result)) { result.slices.pop(); result.omittedRefs.push(ref); if (q.format === 'xml') result.xml = render(); }
  }
  if (!payloadFits(result)) throw new KnowledgeError('BUDGET_EXCEEDED', 'Hydration metadata exceeds budget');
  return result;
}
