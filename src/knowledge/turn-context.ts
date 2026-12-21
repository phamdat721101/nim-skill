/**
 * src/knowledge/turn-context.ts — per-turn KV-safe context for `harness ctx` (PRD 31 T6, A5).
 * Tier-0 prefix (AGENTS.md + approved skill headers) is frozen per session: its
 * hash is pinned on first use and returned byte-identically afterwards, even as
 * memory grows. The tail is live: a ≤budget-token <context> XML holding the file
 * list plus BM25 memory hits, the lessons citing hit episodes (causal 1-hop), and
 * 1-hop active graph neighbours. Provisional lessons are included and labelled.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { estimateTokens } from '../tokens.js';
import { hash, type KnowledgeError } from './schema.js';
import type { KnowledgeStore } from './store.js';
import { MemoryContextSession, packMemory, xmlEscape } from './context.js';
import { queryMemory, type MemoryHit } from './retrieval.js';
import { graphQuery } from './graph.js';

export interface TurnContextInput { intent: string; files?: string[]; workspaceRoot: string; prefixFile?: string; sessionFile?: string; budget?: number }
export interface TurnContext { xml: string; tokens: number; prefixHash: string; snapshotSequence: number; pinned: boolean; memoryIds: string[]; omittedIds: string[]; warnings: string[] }

interface PinnedPrefix { prefixHash: string; snapshotSequence: number; createdAt: string }

function frozenPrefix(store: KnowledgeStore | null, rules: string, sessionFile: string | undefined): { prefixHash: string; snapshotSequence: number; pinned: boolean } {
  if (sessionFile && existsSync(sessionFile)) {
    const p = JSON.parse(readFileSync(sessionFile, 'utf8')) as PinnedPrefix;
    return { prefixHash: p.prefixHash, snapshotSequence: p.snapshotSequence, pinned: true };
  }
  const session = store ? new MemoryContextSession(store, rules, '') : null;
  const fresh = { prefixHash: session?.prefixHash ?? hash([{ text: rules }]), snapshotSequence: session?.snapshotSequence ?? 0 };
  if (sessionFile) {
    mkdirSync(dirname(sessionFile), { recursive: true });
    writeFileSync(sessionFile, JSON.stringify({ ...fresh, createdAt: new Date().toISOString() }) + '\n', { mode: 0o600 });
  }
  return { ...fresh, pinned: false };
}

export async function assembleTurnContext(store: KnowledgeStore | null, input: TurnContextInput): Promise<TurnContext> {
  const budget = input.budget ?? 400;
  const warnings: string[] = [];
  const prefixPath = resolve(input.workspaceRoot, input.prefixFile ?? 'AGENTS.md');
  const rules = existsSync(prefixPath) ? readFileSync(prefixPath, 'utf8') : '';
  const prefix = frozenPrefix(store, rules, input.sessionFile);

  const fileTags = (input.files ?? []).slice(0, 20).map((f) => {
    const abs = resolve(input.workspaceRoot, f);
    const lines = existsSync(abs) && statSync(abs).isFile() ? readFileSync(abs, 'utf8').split('\n').length : 0;
    return `<file path="${xmlEscape(f)}" lines="${lines}"${lines ? '' : ' missing="true"'}/>`;
  });
  const head = `<context intent="${xmlEscape(input.intent.slice(0, 200))}"><files>${fileTags.join('')}</files>`;
  const close = '</context>';

  let hits: Array<MemoryHit & { text?: string }> = [];
  if (store && input.intent.trim()) {
    try {
      const q = await queryMemory(store, input.intent.slice(0, 8000), { topK: 3, includeProvisional: true, budget: 2000 });
      hits = q.hits;
      const origins = [...new Set(q.hits.map((h) => h.recordId))].slice(0, 10);
      // Causal 1-hop (R1): lessons whose episodeRefs cite a hit episode. Provisional
      // edges are not graph-routable until approved, so the lesson's own refs are used.
      const causal = store.snapshot().records.filter((r) => r.kind === 'lesson' && (r.status === 'active' || r.status === 'provisional') && r.payload.episodeRefs.some((ref) => origins.includes(ref.id)) && !origins.includes(r.id));
      hits = [...causal.map((r) => ({ id: r.id, recordId: r.id, kind: r.kind, status: r.status, summary: r.kind === 'lesson' ? r.payload.statement.slice(0, 160) : '', score: 0, citations: r.provenance, conflictsWith: [] }) as MemoryHit), ...hits];
      if (origins.length && store.config.graph) {
        const g = graphQuery(store, { origins, relations: ['related'], direction: 'outgoing', maxDepth: 1, includeProvisional: true });
        const neighbours = g.nodes.filter((n) => !origins.includes(n.id) && !hits.some((h) => h.id === n.id)).map((n) => ({ id: n.id, recordId: n.id, kind: n.kind, status: n.status, summary: n.summary, score: 0, citations: n.citations, conflictsWith: [] }) as MemoryHit);
        hits = [...neighbours, ...hits];
      }
    } catch (e) { warnings.push(`memory: ${(e as KnowledgeError).code ?? (e as Error).message}`); }
  }
  const remaining = budget - estimateTokens(head + close);
  const packed = remaining >= estimateTokens('<memory_context></memory_context>') ? packMemory(hits, remaining) : { xml: '', omittedIds: hits.map((h) => h.id), estimatedTokens: 0 };
  const xml = head + packed.xml + close;
  return { xml, tokens: estimateTokens(xml), prefixHash: prefix.prefixHash, snapshotSequence: prefix.snapshotSequence, pinned: prefix.pinned, memoryIds: hits.map((h) => h.id).filter((id) => !packed.omittedIds.includes(id)), omittedIds: packed.omittedIds, warnings };
}
