import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { buildCorpusStats, scoreBm25, tokenizeIdentifier } from '../search/bm25.js';
import { estimateTokens } from '../tokens.js';
import { extractionChunks, withDeadline } from './ingest.js';
import { hash, KnowledgeError, skillHeader, type Citation, type KnowledgeRecord } from './schema.js';
export { skillHeader } from './schema.js';
import { KnowledgeStore, writeDurable, type KnowledgeSnapshot } from './store.js';

export type MemoryTier = 'all' | 'semantic' | 'episodic' | 'procedural';
export interface MemoryHit { id: string; recordId: string; kind: KnowledgeRecord['kind']; status: KnowledgeRecord['status']; summary: string; score: number; citations: Citation[]; conflictsWith: string[]; }
export interface QueryOptions { tier?: MemoryTier; topK?: number; budget?: number; includeProvisional?: boolean; sequence?: number; embedding?: EmbeddingAdapter; signal?: AbortSignal; }
export interface MemoryQueryResult { schemaVersion: 1; snapshotSequence: number; hits: MemoryHit[]; omittedCount: number; budget: { limit: number; used: number; countingMode: 'estimated' }; warnings: string[]; }
export interface EmbeddingAdapter { model: string; dimensions: number; remote?: boolean; embed(texts: string[], signal: AbortSignal): Promise<number[][]>; }
interface Document { id: string; record: KnowledgeRecord; text: string; citations: Citation[]; }
interface TokenCache { version: number; entries: Record<string, { hash: string; tokens: string[]; tokensHash: string }>; }

function recordText(record: KnowledgeRecord): string {
  switch (record.kind) {
    case 'fact': return record.payload.statement;
    case 'episode': return `${record.payload.taskId}\n${record.payload.action}\n${record.payload.outcome}\n${record.payload.observations}`;
    case 'procedure': return [record.payload.name, record.payload.description, ...record.payload.triggers, ...record.payload.steps].join('\n');
    case 'source': return record.payload.locator;
    case 'relationship': return '';
    case 'lesson': case 'reuse-outcome': return '';
  }
}
function documents(snapshot: KnowledgeSnapshot): Document[] {
  return snapshot.records.flatMap(record => {
    if (record.kind === 'relationship' || record.kind === 'lesson' || record.kind === 'reuse-outcome') return [];
    if (record.kind === 'source') {
      const text = snapshot.sources.get(record.payload.contentHash)!;
      return extractionChunks(record, text).map((chunk, i) => ({ id: `${record.id}:chunk:${i}`, record, text: text.split('\n').slice(chunk.startLine - 1, chunk.endLine).join('\n'), citations: [chunk.citation] }));
    }
    const text = recordText(record), out: Document[] = [];
    for (let i = 0; i < text.length; i += 1600) out.push({ id: `${record.id}:chunk:${i / 1600}`, record, text: text.slice(i, i + 1600), citations: record.provenance });
    return out;
  });
}
function loadCache<T>(store: KnowledgeStore, name: string): T | undefined {
  try { const path = store.path('index', name); return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as T : undefined; } catch { return undefined; }
}
export function writeProjection(store: KnowledgeStore, relative: string[], text: string): void {
  const tmp = store.path('staging', 'view-' + randomUUID());
  try { writeDurable(tmp, text); const destination = store.path(...relative); mkdirSync(store.path(...relative.slice(0, -1)), { recursive: true }); renameSync(tmp, destination); }
  finally { if (existsSync(tmp)) rmSync(tmp); }
}
function indexedTokens(store: KnowledgeStore, docs: Document[], warnings: string[]): string[][] {
  const cache = loadCache<TokenCache>(store, 'lexical.json');
  const entries: TokenCache['entries'] = Object.create(null) as TokenCache['entries'];
  const tokens = docs.map(doc => {
    const digest = hash(doc.text), old = cache?.version === 2 ? cache.entries?.[doc.id] : undefined;
    const valid = old?.hash === digest && Array.isArray(old.tokens) && old.tokens.every(t => typeof t === 'string') && old.tokensHash === hash(old.tokens);
    if (old && !valid && !warnings.includes('Damaged lexical cache rebuilt')) warnings.push('Damaged lexical cache rebuilt');
    const next = valid ? old.tokens : tokenizeIdentifier(doc.text);
    entries[doc.id] = { hash: digest, tokens: next, tokensHash: hash(next) };
    return next;
  });
  try { writeProjection(store, ['index', 'lexical.json'], JSON.stringify({ version: 2, entries })); } catch { warnings.push('Lexical cache unavailable; query used canonical records'); }
  return tokens;
}
function validateVector(vector: number[] | undefined, dimensions: number): vector is number[] { return !!vector && vector.length === dimensions && vector.every(Number.isFinite) && vector.some(n => n !== 0); }
function cosine(a: number[], b: number[]): number { return a.reduce((sum, n, i) => sum + n * b[i]!, 0) / Math.sqrt(a.reduce((s, n) => s + n * n, 0) * b.reduce((s, n) => s + n * n, 0)); }
async function denseRanks(store: KnowledgeStore, docs: Document[], query: string, adapter: EmbeddingAdapter, signal?: AbortSignal): Promise<Array<{ index: number; score: number }>> {
  if (!adapter.model || !Number.isInteger(adapter.dimensions) || adapter.dimensions < 1 || adapter.dimensions > 65536 || adapter.remote && !store.config.network) throw new KnowledgeError('INVALID_INPUT', 'Embedding adapter is not allowed');
  const cacheName = 'vectors-' + hash({ model: adapter.model, dimensions: adapter.dimensions }).slice(0, 32) + '.json';
  const cache = loadCache<Record<string, number[]>>(store, cacheName) ?? {};
  const missing = docs.filter(doc => !validateVector(cache[hash(doc.text)], adapter.dimensions));
  const texts = [query, ...missing.map(doc => doc.text)];
  const vectors = await withDeadline(s => adapter.embed(texts, s), store.config.timeoutMs, signal);
  if (!Array.isArray(vectors) || vectors.length !== texts.length || vectors.some(v => !validateVector(v, adapter.dimensions))) throw new KnowledgeError('INVALID_INPUT', 'Incompatible embedding result');
  missing.forEach((doc, i) => { cache[hash(doc.text)] = vectors[i + 1]!; });
  try { writeProjection(store, ['index', cacheName], JSON.stringify(cache)); } catch { /* optional cache: ranking still uses this call's verified vector shape */ }
  return docs.map((doc, index) => ({ index, score: cosine(vectors[0]!, cache[hash(doc.text)]!) })).sort((a, b) => b.score - a.score || docs[a.index]!.id.localeCompare(docs[b.index]!.id));
}
function tierMatches(record: KnowledgeRecord, tier: MemoryTier): boolean {
  return tier === 'all' || (tier === 'semantic' && ['source', 'fact'].includes(record.kind)) || (tier === 'episodic' && record.kind === 'episode') || (tier === 'procedural' && record.kind === 'procedure');
}
function hit(doc: Document, score: number): MemoryHit {
  return { id: doc.id, recordId: doc.record.id, kind: doc.record.kind, status: doc.record.status, summary: doc.text.replace(/\s+/g, ' ').slice(0, 160), score, citations: doc.citations, conflictsWith: doc.record.kind === 'fact' ? doc.record.payload.conflictsWith : [] };
}

export async function queryMemory(store: KnowledgeStore, query: string, opts: QueryOptions = {}): Promise<MemoryQueryResult> {
  const budget = opts.budget ?? 2000, topK = opts.topK ?? 5, tier = opts.tier ?? 'all';
  if (!query.trim() || query.length > 8000 || !Number.isInteger(budget) || budget < 1 || !Number.isInteger(topK) || topK < 1 || topK > 50 || !['all', 'semantic', 'episodic', 'procedural'].includes(tier)) throw new KnowledgeError('INVALID_INPUT', 'Invalid memory query bounds');
  const snapshot = store.snapshot(opts.sequence), warnings: string[] = [];
  const docs = documents(snapshot).filter(d => tierMatches(d.record, tier) && (d.record.status === 'active' || opts.includeProvisional && d.record.status === 'provisional'));
  const tokens = indexedTokens(store, docs, warnings), stats = buildCorpusStats(tokens), q = tokenizeIdentifier(query);
  const lexical = docs.map((doc, index) => ({ index, score: scoreBm25(q, tokens[index]!, stats) })).filter(h => h.score > 0).sort((a, b) => b.score - a.score || docs[a.index]!.id.localeCompare(docs[b.index]!.id));
  let ranks = lexical;
  if (opts.embedding && docs.length) {
    try {
      const dense = await denseRanks(store, docs, query, opts.embedding, opts.signal), scores = new Map<number, number>();
      for (const list of [lexical, dense]) list.forEach((r, i) => scores.set(r.index, (scores.get(r.index) ?? 0) + 1 / (60 + i + 1)));
      ranks = [...scores].map(([index, score]) => ({ index, score })).sort((a, b) => b.score - a.score || docs[a.index]!.id.localeCompare(docs[b.index]!.id));
    } catch { warnings.push('Embedding unavailable or incompatible; BM25 fallback'); }
  }
  const candidates = ranks.map(r => hit(docs[r.index]!, r.score));
  // A relevant fact must disclose active contradictions, even if their wording differs.
  const conflictIds = new Set(candidates.slice(0, topK).flatMap(c => c.conflictsWith));
  for (const r of snapshot.records) if (r.kind === 'relationship' && r.status === 'active' && r.payload.relation === 'contradicts') {
    if (candidates.slice(0, topK).some(c => c.recordId === r.payload.from)) conflictIds.add(r.payload.to);
    if (candidates.slice(0, topK).some(c => c.recordId === r.payload.to)) conflictIds.add(r.payload.from);
  }
  for (const id of conflictIds) { const doc = docs.find(d => d.record.id === id); if (doc && !candidates.some(c => c.recordId === id)) candidates.splice(Math.min(topK - 1, candidates.length), 0, hit(doc, 0)); }
  const hits: MemoryHit[] = []; let used = 0;
  for (const candidate of candidates.slice(0, topK)) {
    const cost = estimateTokens(JSON.stringify(candidate));
    if (used + cost > budget) { warnings.push('Candidate omitted by token budget'); continue; }
    hits.push(candidate); used += cost;
  }
  if ([...conflictIds].some(id => !hits.some(h => h.recordId === id))) warnings.push('Contradictory evidence omitted; hydrate related records before resolving');
  return { schemaVersion: 1, snapshotSequence: snapshot.sequence, hits, omittedCount: candidates.length - hits.length, budget: { limit: budget, used, countingMode: 'estimated' }, warnings };
}

export function hydrateMemory(store: KnowledgeStore, ids: string[], opts: { sequence?: number; budget?: number; includeProvisional?: boolean } = {}): { snapshotSequence: number; slices: Array<MemoryHit & { text: string }>; omittedIds: string[]; estimatedTokens: number } {
  const budget = opts.budget ?? 2000;
  if (!ids.length || ids.length > 10 || !Number.isInteger(budget) || budget < 1) throw new KnowledgeError('INVALID_INPUT', 'Invalid hydration bounds');
  const snapshot = store.snapshot(opts.sequence), docs = documents(snapshot), slices: Array<MemoryHit & { text: string }> = [], omittedIds: string[] = []; let used = 0;
  for (const id of ids) {
    const matches = docs.filter(d => d.id === id || d.record.id === id);
    if (!matches.length) throw new KnowledgeError('NOT_FOUND', 'Memory record not found');
    for (const doc of matches) {
      if (doc.record.status !== 'active' && !(opts.includeProvisional && doc.record.status === 'provisional')) { omittedIds.push(doc.id); continue; }
      const slice = { ...hit(doc, 0), text: doc.text }, cost = estimateTokens(JSON.stringify(slice));
      if (used + cost > budget) { omittedIds.push(doc.id); continue; }
      slices.push(slice); used += cost;
    }
  }
  return { snapshotSequence: snapshot.sequence, slices, omittedIds, estimatedTokens: used };
}

export function traverseMemory(store: KnowledgeStore, origin: string, relation: 'supports' | 'contradicts' | 'supersedes' | 'related', depth = 1): KnowledgeRecord[] {
  if (!['supports', 'contradicts', 'supersedes', 'related'].includes(relation) || !Number.isInteger(depth) || depth < 0) throw new KnowledgeError('INVALID_INPUT', 'Invalid traversal bounds');
  const records = store.snapshot().records;
  if (!records.some(r => r.id === origin)) throw new KnowledgeError('NOT_FOUND', 'Origin not found');
  const visited = new Set([origin]), results: KnowledgeRecord[] = []; let frontier = [origin];
  for (let i = 0; i < Math.min(3, depth) && frontier.length; i++) {
    const next: string[] = [];
    for (const id of frontier) for (const r of records) if (r.kind === 'relationship' && r.status === 'active' && r.payload.from === id && r.payload.relation === relation && !visited.has(r.payload.to)) {
      visited.add(r.payload.to); const target = records.find(t => t.id === r.payload.to && t.status === 'active');
      if (target) { results.push(target); next.push(target.id); }
    }
    frontier = next;
  }
  return results;
}

export function rebuildViews(store: KnowledgeStore): { sequence: number; facts: number; procedures: number } {
  const snapshot = store.snapshot(), active = snapshot.records.filter(r => r.status === 'active'), facts = snapshot.records.filter(r => r.kind === 'fact');
  const pages = facts.filter(f => f.status === 'active').map(f => `- [[${f.id}]]`);
  for (const fact of facts) writeProjection(store, ['wiki', fact.id + '.md'], `# ${fact.id}\n\nStatus: ${fact.status}\n\n${fact.payload.statement}\n\n${fact.payload.conflictsWith.filter(id => facts.some(f => f.id === id)).map(id => `Conflicts: [[${id}]]`).join('\n')}\n\nBacklinks: ${facts.filter(f => f.payload.conflictsWith.includes(fact.id)).map(f => `[[${f.id}]]`).join(', ')}\n\nSource versions: ${fact.provenance.map(c => c.sourceVersionHash).join(', ')}\n`);
  writeProjection(store, ['wiki', 'INDEX.md'], '# Memory index\n\n' + pages.join('\n') + '\n');
  writeProjection(store, ['memory.md'], '# Project memory\n\n' + facts.filter(f => f.status === 'active').map(f => `- ${f.payload.statement} [[${f.id}]]`).join('\n') + '\n');
  let procedures = 0;
  for (const record of snapshot.records) if (record.kind === 'procedure') {
    if (record.status !== 'active' || !record.approval) {
      const oldActive = store.path('skills', record.id, 'SKILL.md');
      if (existsSync(oldActive)) rmSync(oldActive);
    }
    const parts = record.status === 'active' && record.approval ? ['skills', record.id, 'SKILL.md'] : ['skills', 'drafts', record.id, 'SKILL.md'];
    const header = skillHeader(record);
    writeProjection(store, parts, `---\nname: ${JSON.stringify(header.name)}\ndescription: ${JSON.stringify(header.description)}\ntrigger_conditions: ${JSON.stringify(header.triggers)}\n---\n\n# ${record.payload.name}\n\n${record.payload.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n\nExpected outputs: ${record.payload.expectedOutputs.join('; ')}\n\nFailure handling: ${record.payload.failureHandling.join('; ')}\n`);
    procedures++;
  }
  indexedTokens(store, documents(snapshot), []);
  return { sequence: snapshot.sequence, facts: facts.length, procedures };
}
