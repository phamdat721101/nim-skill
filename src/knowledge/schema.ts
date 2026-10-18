import { createHash } from 'node:crypto';
import { z } from 'zod';
import { estimateTokens } from '../tokens.js';

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const short = z.string().min(1).max(128);
const texts = z.array(z.string().min(1).max(500)).max(20);
export const recordRefSchema = z.object({ id, versionHash: digest }).strict();
export type RecordRef = z.infer<typeof recordRefSchema>;
export const graphConfigSchema = z.object({ enabled: z.boolean().default(true), maxDepth: z.number().int().min(0).max(3).default(2), maxNodes: z.number().int().min(1).max(100).default(40), maxEdges: z.number().int().min(1).max(500).default(80), budget: z.number().int().min(1).max(8000).default(2000) }).strict();
const learningConfigSchema = z.object({ enabled: z.boolean().default(true), mode: z.literal('advisory').default('advisory'), topK: z.number().int().min(1).max(20).default(5), budget: z.number().int().min(1).max(8000).default(1500) }).strict();
export const sourceMetadataSchema = z.object({
  confidence: z.number().min(0).max(1).optional(),
  locations: z.array(z.object({ startLine: z.number().int().positive(), endLine: z.number().int().positive(), page: z.number().int().positive().optional(), bbox: z.tuple([z.number().nonnegative(), z.number().nonnegative(), z.number().nonnegative(), z.number().nonnegative()]).optional(), startMs: z.number().nonnegative().optional(), endMs: z.number().nonnegative().optional() }).strict()).default([]),
}).strict();
export const knowledgeConfigSchema = z.object({
  root: z.string().min(1).default('.nim-memory'),
  projectId: id.default('default'),
  maxSourceBytes: z.number().int().positive().max(50_000_000).default(5_000_000),
  network: z.boolean().default(false),
  allowedHosts: z.array(z.string().min(1)).default([]),
  timeoutMs: z.number().int().positive().default(30_000),
  captureEpisodes: z.boolean().default(false),
  graph: z.union([graphConfigSchema, z.literal(false)]).default(false),
  learning: z.union([learningConfigSchema, z.literal(false)]).default(false),
}).strict();
export type KnowledgeConfig = z.input<typeof knowledgeConfigSchema>;
export type ResolvedKnowledgeConfig = z.output<typeof knowledgeConfigSchema>;

export const citationSchema = z.object({
  sourceId: id, sourceVersionHash: digest, contentHash: digest,
  startLine: z.number().int().positive(), endLine: z.number().int().positive(), quoteHash: digest,
  locator: z.object({ page: z.number().int().positive().optional(), bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(), startMs: z.number().nonnegative().optional(), endMs: z.number().nonnegative().optional() }).strict().optional(),
}).strict();
export type Citation = z.infer<typeof citationSchema>;
const base = {
  schemaVersion: z.literal(1), id, projectId: id, revision: z.number().int().positive(),
  status: z.enum(['draft', 'provisional', 'active', 'superseded', 'retracted']),
  createdAt: z.string().datetime(), origin: z.object({ actor: z.string().min(1), producer: z.string().min(1), recipe: z.string().min(1) }).strict(),
  provenance: z.array(citationSchema),
  approval: z.object({ actor: z.string().min(1), reason: z.string().min(1), at: z.string().datetime() }).strict().optional(),
};
const source = z.object({ ...base, kind: z.literal('source'), payload: z.object({
  sourceType: z.string().min(1), locator: z.string().min(1), originalHash: digest.optional(), contentHash: digest,
  parser: z.string().min(1), unitCount: z.number().int().nonnegative(), warnings: z.array(z.string()),
  metadata: sourceMetadataSchema.optional(),
  repository: z.object({ root: z.string(), revision: z.string().regex(/^[a-f0-9]{40,64}$/), path: z.string() }).strict().optional(),
}).strict() }).strict();
const fact = z.object({ ...base, kind: z.literal('fact'), payload: z.object({
  statement: z.string().min(1), entities: z.array(id), claimType: z.enum(['observation', 'inference', 'preference']), conflictsWith: z.array(id),
}).strict() }).strict();
const episode = z.object({ ...base, kind: z.literal('episode'), payload: z.object({
  sessionId: id, taskId: z.string().min(1), turnId: id, action: z.string().min(1), tool: z.string().min(1),
  outcome: z.enum(['SUCCESS', 'FAILURE', 'TIMEOUT', 'CANCELLED']), observations: z.string().max(8000),
  evidence: z.array(digest), verified: z.boolean(),
  verification: z.object({ source: z.enum(['harness', 'host']), checks: z.array(z.object({ strategy: z.string().min(1), pass: z.boolean() }).strict()).min(1) }).strict().optional(),
}).strict() }).strict();
const procedure = z.object({ ...base, kind: z.literal('procedure'), payload: z.object({
  name: z.string().min(1), description: z.string().min(1), triggers: z.array(z.string().min(1)).min(1),
  parameters: z.record(z.string()), steps: z.array(z.string().min(1)).min(1), preconditions: z.array(z.string()),
  expectedOutputs: z.array(z.string()).min(1), failureHandling: z.array(z.string()).min(1),
  episodeIds: z.array(id).min(1), evidence: z.array(digest).min(1),
}).strict() }).strict();
const relationship = z.object({ ...base, kind: z.literal('relationship'), payload: z.object({
  from: id, to: id, relation: z.enum(['supports', 'contradicts', 'supersedes', 'related']),
}).strict() }).strict();
export const verificationRefSchema = z.object({ episode: recordRefSchema, receiptHash: digest }).strict();
export const safeRelativePath = z.string().min(1).max(500).regex(/^(?!\/|[A-Za-z]:)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*\\).+$/);
export const lessonPayloadSchema = z.object({
  statement: z.string().min(1).max(2000), claimType: z.enum(['inference', 'observation']), failureClass: z.string().min(1).max(80),
  trigger: z.object({ tool: short.optional(), action: short.optional(), identifiers: z.array(short).max(20), errorCodes: z.array(short).max(20), pathGlobs: z.array(safeRelativePath).max(20) }).strict(),
  scope: z.object({ projectId: id, stack: z.array(short).max(20), versionConstraints: z.array(z.string().min(3).max(500).regex(/^[\w@/.:-]+=[^=\s]+$/)).max(20) }).strict(),
  preconditions: texts, counterexamples: z.array(recordRefSchema).max(20), episodeRefs: z.array(recordRefSchema).min(1).max(20), verificationRefs: z.array(verificationRefSchema).max(20),
}).strict();
const lesson = z.object({ ...base, schemaVersion: z.literal(2), kind: z.literal('lesson'), payload: lessonPayloadSchema }).strict();
export const reusePayloadSchema = z.object({ eventId: id, lesson: recordRefSchema, episode: recordRefSchema, applicability: z.enum(['applicable', 'rejected', 'uncertain']), outcome: z.enum(['avoided', 'repeated', 'unrelated', 'unknown']), reason: z.string().min(1).max(2000), verificationRefs: z.array(verificationRefSchema).max(20) }).strict();
const reuseOutcome = z.object({ ...base, schemaVersion: z.literal(2), kind: z.literal('reuse-outcome'), payload: reusePayloadSchema }).strict();
const pinnedRelationship = relationship.extend({ schemaVersion: z.literal(2), payload: relationship.shape.payload.extend({ fromVersionHash: digest, toVersionHash: digest }).strict() }).strict();
export const proposedRecordSchema = z.union([source, fact, episode, procedure, relationship, lesson, reuseOutcome, pinnedRelationship]);
const storedOptions = proposedRecordSchema.options.map(option => option.extend({ versionHash: digest }));
export const storedRecordSchema = z.union([storedOptions[0]!, storedOptions[1]!, ...storedOptions.slice(2)]);
export type ProposedRecord = z.infer<typeof proposedRecordSchema>;
export type KnowledgeRecord = ProposedRecord & { versionHash: string };
/** One grounding rule for commits, isolated research, and future adapters. */
export function assertCitation(citation: Citation, source: KnowledgeRecord | undefined, content: string | undefined): void {
  if (source?.kind !== 'source' || source.id !== citation.sourceId || source.versionHash !== citation.sourceVersionHash || source.payload.contentHash !== citation.contentHash || content === undefined) throw new KnowledgeError('INVALID_CITATION', 'Citation source mismatch');
  const lines = content.split('\n');
  if (citation.endLine < citation.startLine || citation.endLine > lines.length || hash(lines.slice(citation.startLine - 1, citation.endLine).join('\n')) !== citation.quoteHash) throw new KnowledgeError('INVALID_CITATION', 'Citation range or quote mismatch');
  if (citation.locator && !source.payload.metadata?.locations.some(l => { const { startLine, endLine, ...locator } = l; return startLine <= citation.startLine && endLine >= citation.endLine && hash(locator) === hash(citation.locator); })) throw new KnowledgeError('INVALID_CITATION', 'Citation document location is not grounded');
}
export const coverageSchema = z.object({ sourceId: id, expectedUnits: z.number().int().nonnegative(), coveredUnits: z.number().int().nonnegative(), omittedUnits: z.number().int().nonnegative() }).strict();
const proposalFields = {
  projectId: id, idempotencyKey: z.string().min(1).max(256), expectedSequence: z.number().int().nonnegative(),
  sourceVersions: z.array(digest),
  sources: z.record(digest, z.string()).default({}), coverage: z.array(coverageSchema),
};
export const proposalSchema = z.union([
  z.object({ ...proposalFields, schemaVersion: z.literal(1), records: z.array(z.union([source, fact, episode, procedure, relationship])).min(1).max(10000) }).strict(),
  z.object({ ...proposalFields, schemaVersion: z.literal(2), records: z.array(proposedRecordSchema).min(1).max(10000) }).strict(),
]);
export type KnowledgeProposal = z.infer<typeof proposalSchema>;
const receiptFields = {
  transactionId: digest, sequence: z.number().int().positive(), previousReceiptHash: digest.nullable(),
  proposalHash: digest, idempotencyKey: z.string(), recordsHash: digest, sourceHashes: z.array(digest),
  checks: z.array(z.string()), createdAt: z.string().datetime(), receiptHash: digest,
};
export const receiptSchema = z.union([
  z.object({ ...receiptFields, schemaVersion: z.literal(1), validator: z.literal('knowledge-v1') }).strict(),
  z.object({ ...receiptFields, schemaVersion: z.literal(2), validator: z.literal('knowledge-v2') }).strict(),
]);
export type CommitReceipt = z.infer<typeof receiptSchema>;

/** Sorted object keys, finite JSON values only: the same bytes drive every receipt. */
export function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
  throw new KnowledgeError('INVALID_INPUT', 'Only finite JSON values can be stored');
}
export function hash(value: unknown): string { return createHash('sha256').update(typeof value === 'string' || value instanceof Uint8Array ? value : canonical(value)).digest('hex'); }
export function seal<T extends ProposedRecord>(record: T): T & { versionHash: string } { return { ...record, versionHash: hash(record) }; }
export function skillHeader(record: KnowledgeRecord & { kind: 'procedure' }): { id: string; name: string; description: string; triggers: string[] } {
  const header = { id: record.id, name: record.payload.name, description: record.payload.description, triggers: record.payload.triggers };
  if (estimateTokens(JSON.stringify(header)) > 70) throw new KnowledgeError('BUDGET_EXCEEDED', 'Skill header exceeds 70 estimated tokens');
  return header;
}
export function recordBase(projectId: string, recordId: string, actor = 'host'): Omit<z.infer<typeof source>, 'kind' | 'payload'> {
  return { schemaVersion: 1, id: recordId, projectId, revision: 1, status: 'active', createdAt: new Date().toISOString(), origin: { actor, producer: 'nim-skill', recipe: 'literal-v1' }, provenance: [] };
}
export const MEMORY_SEAMS = { transport: 'memory:transport', timeout: 'memory:timeout', state: 'memory:state', boundary: 'memory:boundary', publication: 'memory:publication' } as const;
export type KnowledgeErrorCode = 'UNSUPPORTED_VERSION' | 'INVALID_INPUT' | 'INVALID_CITATION' | 'COVERAGE_INCOMPLETE' | 'CONFLICT' | 'CORRUPT_STORE' | 'LOCKED' | 'CAPABILITY_UNAVAILABLE' | 'ADAPTER_FAILED' | 'TIMEOUT' | 'SECRET_REJECTED' | 'BUDGET_EXCEEDED' | 'NOT_FOUND' | 'APPROVAL_REQUIRED';
export class KnowledgeError extends Error {
  readonly seam: typeof MEMORY_SEAMS[keyof typeof MEMORY_SEAMS];
  constructor(readonly code: KnowledgeErrorCode, message: string) {
    super(message); this.name = 'KnowledgeError';
    this.seam = code === 'ADAPTER_FAILED' ? MEMORY_SEAMS.transport : code === 'TIMEOUT' ? MEMORY_SEAMS.timeout : code === 'CONFLICT' || code === 'LOCKED' ? MEMORY_SEAMS.state : code === 'CORRUPT_STORE' ? MEMORY_SEAMS.publication : MEMORY_SEAMS.boundary;
  }
}
