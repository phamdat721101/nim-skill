/**
 * src/jobs/schema.ts — nim-harness data contracts (PRD 31).
 * One Zod schema per persisted shape; canonical hashing reuses knowledge/schema.ts
 * so job ids, batch ids and receipts share the receipt-chain byte discipline.
 */
import { z } from 'zod';
import { canonical, hash } from '../knowledge/schema.js';

export class HarnessError extends Error {
  constructor(readonly code: 'INVALID_INPUT' | 'NOT_FOUND' | 'LOCKED' | 'CONFLICT' | 'BLOCKED' | 'ISOLATION_UNAVAILABLE' | 'DISABLED' | 'TRANSPORT', message: string) {
    super(message);
    this.name = 'HarnessError';
  }
}

const relPath = z.string().min(1).max(500).refine((p) => !p.startsWith('/') && !/^[A-Za-z]:/.test(p) && !p.split('/').includes('..') && !p.includes('\\'), 'must be a safe relative path');
const glob = relPath;
const jobId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/, 'job id: lowercase [a-z0-9_-], ≤64 chars');

export const JOB_STATUSES = ['QUEUED', 'RUNNING', 'PASSED', 'FAILED', 'REFUSED', 'BLOCKED', 'PAUSED', 'CANCELLED', 'COMMITTED', 'MERGED'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
/** Terminal-success states a resumed batch never re-runs when the spec hash is unchanged. */
export const DONE_STATUSES: ReadonlySet<JobStatus> = new Set(['PASSED', 'COMMITTED', 'MERGED']);

export const jobSpecSchema = z.object({
  id: jobId.optional(),
  kind: z.enum(['command', 'agent', 'consolidate']).default('command'),
  argv: z.array(z.string()).min(1).optional(),
  shell: z.string().min(1).optional(),
  isolation: z.enum(['local', 'git-worktree', 'remote']).optional(),
  allowedPaths: z.array(glob).max(100).default(['**']),
  verify: z.array(z.string().min(1)).max(20).default([]),
  dependsOn: z.array(jobId).max(50).default([]),
  timeoutMs: z.number().int().positive().max(86_400_000).optional(),
  maxCostUsd: z.number().nonnegative().optional(),
  env: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/)).max(50).default([]),
  complexity: z.enum(['low', 'high']).optional(),
  /** The owner expects this job to skip, delete or redefine checks. No default, so existing spec hashes stay the same. */
  mayChangeChecks: z.boolean().optional(),
  inputs: z.object({ files: z.array(relPath).max(1000) }).strict().optional(),
}).strict().refine((s) => (s.argv ? 1 : 0) + (s.shell ? 1 : 0) === 1 || s.kind === 'consolidate', 'exactly one of argv or shell is required');
export type JobSpecInput = z.input<typeof jobSpecSchema>;
export type JobSpec = z.output<typeof jobSpecSchema> & { id: string };

export const batchSpecSchema = z.object({
  version: z.literal(1),
  base: z.string().min(1).max(200).default('HEAD'),
  concurrency: z.number().int().min(1).max(64).optional(),
  maxCostUsd: z.number().nonnegative().optional(),
  maxDurationMs: z.number().int().positive().optional(),
  prefilter: z.object({
    plugins: z.array(relPath).min(1).max(20),
    fanOut: z.object({ template: z.record(z.unknown()), groupSize: z.number().int().min(1).max(1000).default(1) }).strict(),
  }).strict().optional(),
  jobs: z.array(z.unknown()).max(1000).default([]),
}).strict();
export type BatchSpecInput = z.input<typeof batchSpecSchema>;
export interface BatchSpec { version: 1; base: string; concurrency?: number; maxCostUsd?: number; maxDurationMs?: number; jobs: JobSpec[] }

export const jobStateSchema = z.object({
  jobId: jobId, batchId: z.string(), specHash: z.string(), status: z.enum(JOB_STATUSES), attempt: z.number().int().nonnegative(),
  pid: z.number().int().positive().optional(), host: z.string().optional(), progress: z.number().min(0).max(100).optional(),
  startedAt: z.string().optional(), endedAt: z.string().optional(), exitCode: z.number().int().nullable().optional(),
  signal: z.string().optional(), errorClass: z.string().optional(), reason: z.string().max(500).optional(),
  tail: z.array(z.string()).default([]), artifactUri: z.string().optional(),
  refusal: z.object({ detected: z.boolean(), pattern: z.string().optional() }).strict().optional(),
  worktree: z.object({ path: z.string(), branch: z.string(), baseSha: z.string() }).strict().optional(),
  cost: z.object({ usd: z.number().nonnegative(), tokens: z.number().int().nonnegative() }).strict().optional(),
  revalidate: z.object({ verdict: z.enum(['true-positive', 'false-positive', 'fixed', 'uncertain']), at: z.string(), detail: z.string().optional() }).strict().optional(),
  commit: z.object({ sha: z.string(), receiptHash: z.string() }).strict().optional(),
}).strict();
export type JobState = z.output<typeof jobStateSchema>;

export const batchRecordSchema = z.object({
  batchId: z.string(), createdAt: z.string(), root: z.string(), base: z.string(), baseSha: z.string().optional(),
  concurrency: z.number().int().positive(), maxCostUsd: z.number().optional(), maxDurationMs: z.number().int().optional(),
  jobs: z.array(z.string()), specs: z.record(z.unknown()), status: z.enum(['RUNNING', 'PAUSED', 'DONE']),
  reason: z.string().optional(),
  /** pid of the detached scheduler last launched for this batch (pre-lock liveness). */
  launcherPid: z.number().int().positive().optional(),
}).strict();
export type BatchRecord = z.output<typeof batchRecordSchema>;

export interface JobEvent { seq: number; at: string; jobId: string; type: string; data?: Record<string, unknown> }

export const receiptCheckSchema = z.object({ name: z.string(), passed: z.boolean(), detail: z.string().max(2000).optional() }).strict();
export type ReceiptCheck = z.output<typeof receiptCheckSchema>;
export const jobReceiptSchema = z.object({
  schemaVersion: z.literal(1), sequence: z.number().int().positive(), previousReceiptHash: z.string().nullable(),
  jobId, batchId: z.string(), specHash: z.string(), baseSha: z.string(), parentSha: z.string(), treeSha: z.string(), diffHash: z.string(), changedFiles: z.array(z.string()),
  checks: z.array(receiptCheckSchema), preCommitHash: z.string(), commitSha: z.string(), createdAt: z.string(), receiptHash: z.string(),
}).strict();
export type JobReceipt = z.output<typeof jobReceiptSchema>;

export const revalidateVerdictSchema = z.object({ verdict: z.enum(['true-positive', 'false-positive', 'fixed', 'uncertain']), detail: z.string().max(2000).optional() }).strict();

const harnessdSchema = z.object({
  socket: z.string().min(1).optional(),
  port: z.number().int().min(1024).max(65535).optional(),
  stateDir: z.string().min(1).optional(),
  isolation: z.enum(['local', 'git-worktree', 'remote']).optional(),
  worktreeRoot: z.string().min(1).optional(),
  maxParallelJobs: z.number().int().min(1).max(64).optional(),
  maxCostUsd: z.number().nonnegative().optional(),
  maxDurationMs: z.number().int().positive().optional(),
  defaultTimeoutMs: z.number().int().positive().optional(),
  tailLines: z.number().int().min(1).max(200).optional(),
  maxOutputChars: z.number().int().min(1000).max(10_000_000).optional(),
  prefilterPlugins: z.array(relPath).optional(),
  router: z.object({ tiers: z.object({ fast: z.string().min(1), frontier: z.string().min(1) }).strict().optional(), highFileCount: z.number().int().positive().optional() }).strict().optional(),
  guards: z.object({
    enforcePathScope: z.boolean().optional(), requireExitZero: z.boolean().optional(), blockSecrets: z.boolean().optional(),
    refusalClassifier: z.boolean().optional(), revalidate: z.object({ enabled: z.boolean().optional(), command: z.string().min(1).optional() }).strict().optional(),
    envPassthrough: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/)).optional(), egressAllowlist: z.array(z.string().min(1)).optional(),
  }).strict().optional(),
  verificationCommands: z.array(z.string().min(1)).optional(),
  memory: z.object({ captureEpisodes: z.boolean().optional(), graduationThreshold: z.number().int().min(1).optional() }).strict().optional(),
}).strict();
export const harnessdConfigSchema = harnessdSchema;

export interface HarnessdConfig {
  socket?: string; port?: number; stateDir: string; isolation: 'local' | 'git-worktree' | 'remote'; worktreeRoot: string;
  maxParallelJobs: number; maxCostUsd?: number; maxDurationMs?: number; defaultTimeoutMs: number; tailLines: number; maxOutputChars: number;
  prefilterPlugins: string[]; router: { tiers: { fast: string; frontier: string }; highFileCount: number };
  guards: { enforcePathScope: boolean; requireExitZero: boolean; blockSecrets: boolean; refusalClassifier: boolean; revalidate: { enabled: boolean; command?: string }; envPassthrough: string[]; egressAllowlist: string[] };
  verificationCommands: string[]; memory: { captureEpisodes: boolean; graduationThreshold: number };
}

/** Absent block ⇒ null (feature off, byte-identical-off). Present ⇒ fully defaulted config. */
export function resolveHarnessdConfig(input: unknown): HarnessdConfig | null {
  if (input === undefined || input === null || input === false) return null;
  const p = harnessdSchema.parse(input);
  return {
    socket: p.socket, port: p.port, stateDir: p.stateDir ?? '.nim/harness', isolation: p.isolation ?? 'local', worktreeRoot: p.worktreeRoot ?? '.nim/harness/worktrees',
    maxParallelJobs: p.maxParallelJobs ?? 4, maxCostUsd: p.maxCostUsd, maxDurationMs: p.maxDurationMs, defaultTimeoutMs: p.defaultTimeoutMs ?? 600_000,
    tailLines: p.tailLines ?? 15, maxOutputChars: p.maxOutputChars ?? 30_000, prefilterPlugins: p.prefilterPlugins ?? [],
    router: { tiers: p.router?.tiers ?? { fast: 'fast', frontier: 'frontier' }, highFileCount: p.router?.highFileCount ?? 20 },
    guards: {
      enforcePathScope: p.guards?.enforcePathScope ?? true, requireExitZero: p.guards?.requireExitZero ?? true, blockSecrets: p.guards?.blockSecrets ?? true,
      refusalClassifier: p.guards?.refusalClassifier ?? true, revalidate: { enabled: p.guards?.revalidate?.enabled ?? true, command: p.guards?.revalidate?.command },
      envPassthrough: p.guards?.envPassthrough ?? [], egressAllowlist: p.guards?.egressAllowlist ?? [],
    },
    verificationCommands: p.verificationCommands ?? [],
    memory: { captureEpisodes: p.memory?.captureEpisodes ?? true, graduationThreshold: p.memory?.graduationThreshold ?? 5 },
  };
}

export const specHashOf = (spec: unknown): string => hash(spec);
export const jobIdFor = (spec: Omit<JobSpec, 'id'>): string => 'j_' + hash(spec).slice(0, 8);
export const batchIdFor = (root: string, batch: { base: string; jobs: JobSpec[] }): string => 'b_' + hash({ root, base: batch.base, jobs: batch.jobs }).slice(0, 8);
export { canonical };

/** Parse one job spec, assigning a deterministic id when omitted. */
export function parseJobSpec(raw: unknown): JobSpec {
  const r = jobSpecSchema.safeParse(raw);
  if (!r.success) throw new HarnessError('INVALID_INPUT', 'Invalid job spec: ' + r.error.issues.map((i) => `${i.path.join('.') || '$'} ${i.message}`).join('; '));
  const { id, ...rest } = r.data;
  return { ...rest, id: id ?? jobIdFor(rest) } as JobSpec;
}

/** Validate ids, dependencies and acyclicity; returns jobs in a stable topological order. */
export function validateDag(jobs: JobSpec[]): JobSpec[] {
  const byId = new Map<string, JobSpec>();
  for (const j of jobs) { if (byId.has(j.id)) throw new HarnessError('INVALID_INPUT', `Duplicate job id ${j.id}`); byId.set(j.id, j); }
  for (const j of jobs) for (const d of j.dependsOn) if (!byId.has(d)) throw new HarnessError('INVALID_INPUT', `Job ${j.id} depends on unknown job ${d}`);
  const order: JobSpec[] = [], mark = new Map<string, 1 | 2>();
  const visit = (j: JobSpec, path: string[]): void => {
    const m = mark.get(j.id);
    if (m === 2) return;
    if (m === 1) throw new HarnessError('INVALID_INPUT', `Dependency cycle: ${[...path, j.id].join(' -> ')}`);
    mark.set(j.id, 1);
    for (const d of j.dependsOn) visit(byId.get(d)!, [...path, j.id]);
    mark.set(j.id, 2); order.push(j);
  };
  for (const j of jobs) visit(j, []);
  return order;
}

/** Parse a whole batch file (prefilter fan-out is expanded by the caller before this). */
export function parseBatchSpec(raw: unknown, extraJobs: JobSpec[] = []): BatchSpec {
  const r = batchSpecSchema.safeParse(raw);
  if (!r.success) throw new HarnessError('INVALID_INPUT', 'Invalid batch spec: ' + r.error.issues.map((i) => `${i.path.join('.') || '$'} ${i.message}`).join('; '));
  const jobs = validateDag([...r.data.jobs.map(parseJobSpec), ...extraJobs]);
  if (!jobs.length) throw new HarnessError('INVALID_INPUT', 'Batch has no jobs');
  return { version: 1, base: r.data.base, concurrency: r.data.concurrency, maxCostUsd: r.data.maxCostUsd, maxDurationMs: r.data.maxDurationMs, jobs };
}
