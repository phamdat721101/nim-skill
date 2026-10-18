import { knowledgeConfigSchema, KnowledgeError, type KnowledgeConfig } from './schema.js';
import { KnowledgeStore, type CommitResult } from './store.js';
import { ingestSource, ingestRepository, type IngestOptions } from './ingest.js';
import { queryMemory, hydrateMemory, rebuildViews, traverseMemory, skillHeader, type QueryOptions } from './retrieval.js';
import { MemoryContextSession, researchMemory, handoffMemory, type HostCapabilities } from './context.js';
import { consolidateMemory, reflectionPacket, importMemoryLog, importMemoryEdit, recordEpisode, type EpisodeInput } from './lifecycle.js';
import { graphQuery, hydrateRecords, type GraphQueryInput, type HydrateRecordsInput } from './graph.js';
import { learn, recallLessons, recordReuseOutcome, type LearnInput, type LessonHostCapabilities, type RecallLessonsInput, type ReuseOutcomeInput } from './learning.js';

/** Construction is read/write-free; persistence starts only when a method is invoked. */
export function createKnowledgeHelper(config: KnowledgeConfig = {}) {
  const store = new KnowledgeStore(knowledgeConfigSchema.parse(config));
  const project = (result: CommitResult): CommitResult => {
    try { rebuildViews(store); } catch { result.warnings.push('Committed; derived views need memory rebuild'); }
    return result;
  };
  return {
    store,
    graphQuery: (input: GraphQueryInput) => graphQuery(store, input),
    hydrateRecords: (input: HydrateRecordsInput) => hydrateRecords(store, input),
    recallLessons: (input: RecallLessonsInput) => recallLessons(store, input),
    learn: (input: LearnInput, host?: LessonHostCapabilities, signal?: AbortSignal) => learn(store, input, host, signal),
    recordReuseOutcome: (input: ReuseOutcomeInput) => recordReuseOutcome(store, input),
    ingest: (locator: string, options?: IngestOptions) => ingestSource(store, locator, options),
    ingestRepository: (root: string, options?: IngestOptions) => ingestRepository(store, root, options),
    propose: (candidate: unknown) => store.propose(candidate),
    commit: (candidate: unknown) => project(store.commit(candidate)),
    commitProposal: (id: string) => project(store.commit(store.readProposal(id))),
    approve: (id: string, actor: string, reason: string) => project(store.approve(id, actor, reason)),
    query: (query: string, options?: QueryOptions) => queryMemory(store, query, options),
    hydrate: (ids: string[], options?: Parameters<typeof hydrateMemory>[2]) => hydrateMemory(store, ids, options),
    traverse: (origin: string, relation: Parameters<typeof traverseMemory>[2], depth?: number) => traverseMemory(store, origin, relation, depth),
    context: (rules: string, pinned: string, maxPrefixTokens?: number) => new MemoryContextSession(store, rules, pinned, maxPrefixTokens),
    research: (query: string, capabilities: HostCapabilities = {}, signal?: AbortSignal) => researchMemory(store, query, capabilities, signal),
    handoff: (input: Parameters<typeof handoffMemory>[1], capabilities?: HostCapabilities) => handoffMemory(store, input, capabilities),
    recordEpisode: (input: EpisodeInput) => recordEpisode(store, input),
    reflect: (sessionId: string, budget?: number) => reflectionPacket(store, sessionId, budget),
    consolidate: (sessionId: string, synthesis?: unknown) => consolidateMemory(store, sessionId, synthesis),
    importLog: (path: string) => importMemoryLog(store, path),
    importEdit: (path: string) => importMemoryEdit(store, path),
    rebuild: () => rebuildViews(store),
    recover: () => ({ ...store.recover(), views: rebuildViews(store) }),
    skillHeaders: () => store.snapshot().records.flatMap(r => r.kind === 'procedure' && r.status === 'active' && r.approval ? [skillHeader(r)] : []),
    loadSkill: (id: string) => {
      const record = store.snapshot().records.find(r => r.id === id);
      if (record?.kind !== 'procedure') throw new KnowledgeError('NOT_FOUND', 'Procedure not found');
      if (record.status !== 'active' || !record.approval) throw new KnowledgeError('APPROVAL_REQUIRED', 'Procedure is not approved for loading');
      return { schemaVersion: 1, header: skillHeader(record), versionHash: record.versionHash, body: record.payload };
    },
  };
}
export type KnowledgeHelper = ReturnType<typeof createKnowledgeHelper>;
export * from './schema.js';
export { KnowledgeStore } from './store.js';
export type { CommitResult, KnowledgeSnapshot } from './store.js';
export type { SourceAdapter, NormalizedSource, IngestOptions, IngestionPacket } from './ingest.js';
export type { QueryOptions, MemoryQueryResult, MemoryHit, MemoryTier, EmbeddingAdapter } from './retrieval.js';
export { packMemory, xmlEscape, MemoryContextSession } from './context.js';
export type { HostCapabilities, ResearchSummary } from './context.js';
export type { EpisodeInput } from './lifecycle.js';
export { graphQuerySchema, hydrateRecordsSchema, GRAPH_SEAMS } from './graph.js';
export type { GraphQueryInput, GraphResult, HydrateRecordsInput, RecordHeader } from './graph.js';
export { recallLessonsSchema, learnSchema } from './learning.js';
export type { LearnInput, LessonHostCapabilities, LearningPacket, RecallLessonsInput, ReuseOutcomeInput } from './learning.js';
