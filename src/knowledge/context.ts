import { z } from 'zod';
import { estimateTokens } from '../tokens.js';
import type { CacheHelper, CacheBlock } from '../harness/types.js';
import { appendHandoff, type HandoffInput } from '../workspace/bootstrap.js';
import { assertCitation, hash, citationSchema, KnowledgeError, type Citation } from './schema.js';
import { KnowledgeStore, assertSafeText } from './store.js';
import { skillHeader, type MemoryHit } from './retrieval.js';
import { withDeadline } from './ingest.js';
import { existsSync, readFileSync } from 'node:fs';
import type { LessonHostCapabilities } from './learning.js';

export interface ResearchSummary { claims: Array<{ claim: string; evidence: string; exactCitations: Citation[] }>; }
const researchSchema = z.object({ claims: z.array(z.object({ claim: z.string().min(1), evidence: z.string().min(1), exactCitations: z.array(citationSchema).min(1) }).strict()).min(1) }).strict();
export interface HostCapabilities extends LessonHostCapabilities {
  countTokens?: (text: string) => number;
  research?: (request: { query: string; snapshotSequence: number; maxReturnTokens: number; signal: AbortSignal }) => Promise<ResearchSummary>;
  checkpoint?: (request: { sessionId: string; handoff: HandoffInput }) => Promise<void>;
  restart?: (request: { sessionId: string; snapshotSequence: number }) => Promise<void>;
}
export function xmlEscape(text: string): string { return text.replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!); }
export function packMemory(hits: Array<MemoryHit & { text?: string }>, budget = 2000): { xml: string; omittedIds: string[]; estimatedTokens: number } {
  if (!Number.isInteger(budget) || budget < estimateTokens('<memory_context></memory_context>')) throw new KnowledgeError('BUDGET_EXCEEDED', 'Memory XML budget is too small');
  const parts: string[] = [], omittedIds: string[] = [];
  for (const hit of hits) {
    const citations = hit.citations.map(c => `<cite source="${xmlEscape(c.sourceId)}" version="${c.sourceVersionHash}" lines="${c.startLine}-${c.endLine}" hash="${c.quoteHash}"/>`).join('');
    const part = `<memory id="${xmlEscape(hit.id)}" kind="${hit.kind}" status="${hit.status}">${xmlEscape(hit.text ?? hit.summary)}${citations}</memory>`;
    if (estimateTokens('<memory_context>' + [...parts, part].join('') + '</memory_context>') > budget) { omittedIds.push(hit.id); continue; }
    parts.push(part);
  }
  const xml = '<memory_context>' + parts.join('') + '</memory_context>';
  return { xml, omittedIds, estimatedTokens: estimateTokens(xml) };
}
export function countHostTokens(text: string, host: HostCapabilities): number {
  const value = host.countTokens ? host.countTokens(text) : estimateTokens(text);
  if (!Number.isInteger(value) || value < 0) throw new KnowledgeError('INVALID_INPUT', 'Host token count is invalid');
  return value;
}

/** Freeze the prefix once. All retrieved content is appended after it. */
export class MemoryContextSession {
  readonly snapshotSequence: number;
  readonly prefixHash: string;
  private readonly stable: CacheBlock[];
  private readonly dynamic: CacheBlock[] = [];
  constructor(store: KnowledgeStore, rules: string, pinned: string, maxPrefixTokens = 8000) {
    assertSafeText(rules); assertSafeText(pinned);
    const snapshot = store.snapshot();
    const headers = snapshot.records.filter(r => r.kind === 'procedure' && r.status === 'active' && r.approval).map(r => { if (r.kind !== 'procedure') throw new Error('unreachable'); return skillHeader(r); }).sort((a, b) => a.id.localeCompare(b.id));
    this.snapshotSequence = snapshot.sequence;
    this.stable = [{ text: rules }, { text: pinned + '\n' + JSON.stringify(headers) }];
    if (estimateTokens(JSON.stringify(this.stable)) > maxPrefixTokens) throw new KnowledgeError('BUDGET_EXCEEDED', 'Pinned prefix exceeds budget; select fewer pinned records');
    this.prefixHash = hash(this.stable);
  }
  append(observation: string): void { assertSafeText(observation); this.dynamic.push({ text: observation }); }
  assemble(cache?: CacheHelper): { payload: CacheBlock[]; prefixHash: string; snapshotSequence: number } {
    const stable = this.stable.map(b => ({ ...b })), dynamic = this.dynamic.map(b => ({ ...b }));
    return { payload: cache ? cache.assemble(stable, dynamic).payload : [...stable, ...dynamic], prefixHash: this.prefixHash, snapshotSequence: this.snapshotSequence };
  }
}

export async function researchMemory(store: KnowledgeStore, query: string, host: HostCapabilities, signal?: AbortSignal): Promise<{ status: 'COMPLETE'; summary: ResearchSummary; tokens: number; countingMode: 'host' | 'estimated' } | { status: 'HANDOFF_REQUIRED'; reason: string }> {
  if (!query.trim()) throw new KnowledgeError('INVALID_INPUT', 'Research query is empty');
  if (!host.research) return { status: 'HANDOFF_REQUIRED', reason: 'Host does not support isolated research' };
  const snapshot = store.snapshot();
  const parsed = researchSchema.safeParse(await withDeadline(s => host.research!({ query, snapshotSequence: snapshot.sequence, maxReturnTokens: 500, signal: s }), store.config.timeoutMs, signal));
  if (!parsed.success) throw new KnowledgeError('INVALID_INPUT', 'Invalid research summary');
  assertSafeText(JSON.stringify(parsed.data));
  for (const claim of parsed.data.claims) for (const c of claim.exactCitations) {
    const source = snapshot.history.find(r => r.versionHash === c.sourceVersionHash && r.id === c.sourceId && r.kind === 'source');
    const content = snapshot.sources.get(c.contentHash);
    assertCitation(c, source, content);
  }
  const tokens = countHostTokens(JSON.stringify(parsed.data), host);
  if (tokens > 500) throw new KnowledgeError('BUDGET_EXCEEDED', 'Research summary exceeds 500 tokens; revise without dropping citations');
  return { status: 'COMPLETE', summary: parsed.data, tokens, countingMode: host.countTokens ? 'host' : 'estimated' };
}

export async function handoffMemory(store: KnowledgeStore, input: { sessionId: string; state: HandoffInput; workspaceRoot: string; contextTokens: number; contextLimit?: number; force?: boolean }, host: HostCapabilities = {}): Promise<{ status: 'CONTINUE' | 'HANDOFF_REQUIRED' | 'RESTARTED'; appended: boolean; threshold: number }> {
  if (!/^[\w.-]+$/.test(input.sessionId) || !Number.isFinite(input.contextTokens) || input.contextTokens < 0 || input.contextLimit !== undefined && (!Number.isFinite(input.contextLimit) || input.contextLimit <= 0)) throw new KnowledgeError('INVALID_INPUT', 'Invalid handoff input');
  const threshold = Math.min(150000, input.contextLimit ? Math.floor(input.contextLimit * 0.75) : 150000);
  if (!input.force && input.contextTokens < threshold) return { status: 'CONTINUE', appended: false, threshold };
  assertSafeText(JSON.stringify(input.state));
  const stateHash = hash({ state: input.state, workspaceRoot: input.workspaceRoot });
  let appended = false;
  // Compare the current snapshot, not every historical hash: A -> B -> A is a change.
  // The tag is part of the same append, so a retry after a crash needs no second write.
  const tag = `memory-handoff:${hash(input.sessionId)}:${stateHash}`;
  const { resolve } = await import('node:path');
  const path = resolve(input.workspaceRoot, 'docs/state/active_session.md');
  const previous = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const latest = previous.slice(previous.lastIndexOf('\n## Session '));
  if (!latest.includes(tag)) {
    appendHandoff(input.workspaceRoot, { ...input.state, output: `${input.state.output}\n${tag}` }); appended = true;
  }
  if (host.checkpoint) await withDeadline(() => host.checkpoint!({ sessionId: input.sessionId, handoff: input.state }), store.config.timeoutMs);
  if (!host.restart) return { status: 'HANDOFF_REQUIRED', appended, threshold };
  await withDeadline(() => host.restart!({ sessionId: input.sessionId, snapshotSequence: store.snapshot().sequence }), store.config.timeoutMs);
  return { status: 'RESTARTED', appended, threshold };
}
