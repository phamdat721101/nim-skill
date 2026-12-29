/**
 * src/jobs/scheduler.ts — resumable DAG scheduler (PRD 31 §Execution; A2/A8/A10/A13).
 * One owner per batch (dead owners are taken over). On (re)start every job that
 * is not DONE with an unchanged spec hash is requeued; orphaned process groups
 * of a crashed owner are killed first. Budget caps pause the batch gracefully.
 */
import { existsSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { classify } from '../error-handler/classify.js';
import { classifyRefusal } from '../guard/refusal.js';
import { scrubbedEnv } from '../guard/credentials.js';
import { isPidAlive } from '../security/file-lock.js';
import type { JobCatalog } from './catalog.js';
import { changedPaths, isGitRepo } from './git.js';
import { isolationFor } from './isolation.js';
import { routeJob } from './router.js';
import { DONE_STATUSES, HarnessError, type BatchRecord, type HarnessdConfig, type JobSpec, type JobState } from './schema.js';
import { buildTail, killProcessGroup, runProcess } from './worker.js';

export interface InternalJobResult { ok: boolean; detail: string }
export interface SchedulerOptions {
  catalog: JobCatalog;
  cfg: HarnessdConfig;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  maxTransientRetries?: number;
  /** Runs non-process job kinds (e.g. consolidate) in-process. */
  runInternal?: (spec: JobSpec, state: JobState) => Promise<InternalJobResult>;
  /** Serialized single-writer hook (A7): called once per finished attempt, in order. */
  onJobEnd?: (state: JobState, spec: JobSpec) => Promise<void>;
}
export interface BatchOutcome { batch: BatchRecord; jobs: Record<string, JobState>; costUsd: number; costUnknownJobs: number; tookOver: boolean }

const BLOCKING: ReadonlySet<string> = new Set(['FAILED', 'REFUSED', 'BLOCKED', 'CANCELLED']);

export function jobFiles(catalog: JobCatalog, batchId: string, jobId: string) {
  const dir = catalog.jobDir(batchId, jobId);
  return { dir, stdout: join(dir, 'stdout.log'), stderr: join(dir, 'stderr.log'), cost: join(dir, 'cost.json'), progress: join(dir, 'progress') };
}

function readCost(file: string): { usd: number; tokens: number } | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { usd?: unknown; tokens?: unknown };
    const usd = Number(raw.usd ?? 0), tokens = Math.trunc(Number(raw.tokens ?? 0));
    return Number.isFinite(usd) && usd >= 0 && Number.isFinite(tokens) && tokens >= 0 ? { usd, tokens } : undefined;
  } catch { return undefined; }
}

export async function runBatch(batchId: string, opts: SchedulerOptions): Promise<BatchOutcome> {
  const { catalog, cfg } = opts;
  const owner = catalog.acquireBatchOwner(batchId);
  if (!owner) throw new HarnessError('LOCKED', `Batch ${batchId} is already being run by a live scheduler`);
  try {
    const batch = catalog.readBatch(batchId);
    if (!batch) throw new HarnessError('NOT_FOUND', `Unknown batch ${batchId}`);
    const specs = new Map(batch.jobs.map((id) => [id, batch.specs[id] as JobSpec]));
    const states = new Map<string, JobState>();
    // Resume normalization: kill orphans of a dead owner, requeue everything not done.
    for (const id of batch.jobs) {
      const s = catalog.readJob(batchId, id)!;
      if (s.status === 'RUNNING' && s.pid && isPidAlive(s.pid)) killProcessGroup(s.pid);
      if (!DONE_STATUSES.has(s.status) && s.status !== 'QUEUED') {
        catalog.appendEvent(batchId, id, 'requeued', { from: s.status });
        s.status = 'QUEUED'; delete s.pid; delete s.reason;
      }
      states.set(id, s); catalog.saveJob(s);
    }
    batch.status = 'RUNNING'; delete batch.reason; catalog.saveBatch(batch);

    const isolation = isolationFor(cfg.isolation);
    const concurrency = cfg.isolation === 'local' ? 1 : batch.concurrency; // A8
    const deadline = batch.maxDurationMs ? Date.now() + batch.maxDurationMs : undefined;
    const pauseCtl = new AbortController();
    let pauseReason: string | undefined;
    const pause = (reason: string) => { if (!pauseReason) { pauseReason = reason; pauseCtl.abort(); } };
    opts.signal?.addEventListener('abort', () => pause('aborted'), { once: true });
    const timer = deadline ? setTimeout(() => pause('max-duration'), Math.max(0, deadline - Date.now())) : undefined;
    timer?.unref();

    let costUsd = 0, costUnknownJobs = 0;
    let memoryChain: Promise<void> = Promise.resolve();
    const running = new Map<string, Promise<void>>();
    const save = (s: JobState, event: string, data?: Record<string, unknown>) => { states.set(s.jobId, s); catalog.saveJob(s); catalog.appendEvent(batchId, s.jobId, event, data); };

    const execute = async (spec: JobSpec): Promise<void> => {
      const s = states.get(spec.id)!;
      const files = jobFiles(catalog, batchId, spec.id);
      mkdirSync(files.dir, { recursive: true });
      for (const f of [files.stdout, files.stderr, files.cost, files.progress]) rmSync(f, { force: true });
      s.status = 'RUNNING'; s.attempt += 1; s.startedAt = new Date().toISOString(); s.host = undefined;
      delete s.exitCode; delete s.endedAt; delete s.errorClass; delete s.refusal; delete s.reason; s.tail = [];
      save(s, 'started', { attempt: s.attempt });
      let cwd = catalog.root, changed = 0;
      try {
        if (spec.kind === 'consolidate') {
          if (!opts.runInternal) throw new HarnessError('DISABLED', 'consolidate jobs need an in-process runner');
          const r = await opts.runInternal(spec, s);
          s.exitCode = r.ok ? 0 : 1; s.tail = r.detail ? r.detail.split('\n').slice(-cfg.tailLines) : [];
          s.status = r.ok ? 'PASSED' : 'FAILED';
        } else {
          const prepared = isolation.prepare({ root: catalog.root, batchId, jobId: spec.id, baseSha: batch.baseSha ?? 'HEAD', worktreeRoot: cfg.worktreeRoot });
          cwd = prepared.cwd; if (prepared.worktree) s.worktree = prepared.worktree;
          const route = routeJob(spec, cfg);
          const env = scrubbedEnv(opts.env ?? process.env, [...cfg.guards.envPassthrough, ...spec.env], {
            NIM_JOB_ID: spec.id, NIM_BATCH_ID: batchId, NIM_JOB_ATTEMPT: String(s.attempt), NIM_MODEL_TIER: route.tier, NIM_MODEL: route.model,
            NIM_JOB_COST_FILE: files.cost, NIM_JOB_PROGRESS_FILE: files.progress, NIM_JOB_FILES: (spec.inputs?.files ?? []).join('\n'),
          });
          const inRepo = cfg.isolation === 'git-worktree' || isGitRepo(cwd);
          const before = inRepo && !prepared.worktree ? new Set(changedPaths(cwd)) : new Set<string>(); // local: shared tree
          const r = await runProcess({ argv: spec.argv, shell: spec.shell, cwd, env, timeoutMs: spec.timeoutMs ?? cfg.defaultTimeoutMs, signal: pauseCtl.signal }, files, (pid) => { s.pid = pid; catalog.saveJob(s); });
          s.exitCode = r.exitCode; if (r.signal) s.signal = r.signal;
          s.tail = buildTail(files, cfg.tailLines, cfg.maxOutputChars);
          if (r.aborted) { s.status = 'QUEUED'; s.attempt -= 1; s.reason = `paused: ${pauseReason ?? 'aborted'}`; }
          else if (r.timedOut) { s.status = 'FAILED'; s.errorClass = 'timeout'; s.reason = `timed out after ${spec.timeoutMs ?? cfg.defaultTimeoutMs}ms`; }
          else if (r.exitCode === 0) s.status = 'PASSED';
          else { s.status = 'FAILED'; s.errorClass = classify(new Error(s.tail.join('\n') || `exit ${r.exitCode}`)).class; }
          if (inRepo) changed = changedPaths(cwd).filter((f) => !before.has(f)).length;
          if (spec.kind === 'agent' && cfg.guards.refusalClassifier && s.status !== 'QUEUED') {
            const verdict = classifyRefusal(s.tail.length ? s.tail : buildTail(files, 50, cfg.maxOutputChars), changed);
            if (verdict.detected) { s.status = 'REFUSED'; s.refusal = verdict; }
          }
          if (spec.kind === 'agent' && inRepo && s.status === 'PASSED' && changed === 0 && s.tail.length === 0) {
            s.status = 'FAILED'; s.errorClass = 'ambiguous'; s.reason = 'empty result: exit 0 with no output and no changed files';
          }
        }
      } catch (e) {
        s.status = 'FAILED'; s.errorClass = 'permanent'; s.reason = (e as Error).message.slice(0, 500);
      }
      const cost = readCost(files.cost);
      if (cost) { s.cost = cost; costUsd += cost.usd; } else if (spec.kind !== 'consolidate' && s.status !== 'QUEUED') costUnknownJobs += 1; // A13
      delete s.pid; s.endedAt = new Date().toISOString();
      const retry = s.status === 'FAILED' && s.errorClass === 'transient' && s.attempt <= (opts.maxTransientRetries ?? 1);
      save(s, s.status === 'QUEUED' ? 'paused' : retry ? 'retrying' : 'finished', { status: s.status, exitCode: s.exitCode ?? null, changed });
      if (s.status !== 'QUEUED' && opts.onJobEnd) {
        const snapshot = { ...s };
        memoryChain = memoryChain.then(() => opts.onJobEnd!(snapshot, spec)).catch((e) => { catalog.appendEvent(batchId, spec.id, 'memory-error', { message: String((e as Error).message).slice(0, 300) }); });
      }
      if (retry) { s.status = 'QUEUED'; catalog.saveJob(s); }
      if (batch.maxCostUsd !== undefined && costUsd >= batch.maxCostUsd) pause('max-cost');
    };

    for (;;) {
      // Propagate dependency failures, then start ready jobs up to the concurrency cap.
      for (const id of batch.jobs) {
        const s = states.get(id)!;
        if (s.status !== 'QUEUED') continue;
        const bad = specs.get(id)!.dependsOn.find((d) => BLOCKING.has(states.get(d)!.status));
        if (bad) { s.status = 'BLOCKED'; s.reason = `dependency ${bad} is ${states.get(bad)!.status}`; save(s, 'blocked', { dependency: bad }); }
      }
      if (!pauseReason) {
        for (const id of batch.jobs) {
          if (running.size >= concurrency) break;
          const s = states.get(id)!, spec = specs.get(id)!;
          if (s.status !== 'QUEUED' || running.has(id)) continue;
          if (!spec.dependsOn.every((d) => DONE_STATUSES.has(states.get(d)!.status))) continue;
          const p = execute(spec).finally(() => running.delete(id));
          running.set(id, p);
        }
      }
      if (running.size === 0) break;
      await Promise.race(running.values());
    }
    if (timer) clearTimeout(timer);
    await memoryChain;
    const remaining = batch.jobs.some((id) => states.get(id)!.status === 'QUEUED');
    batch.status = remaining || pauseReason ? 'PAUSED' : 'DONE';
    if (pauseReason) batch.reason = pauseReason;
    catalog.saveBatch(batch);
    catalog.appendEvent(batchId, '-', 'batch', { status: batch.status, reason: batch.reason ?? null, costUsd, costUnknownJobs });
    return { batch, jobs: Object.fromEntries(states), costUsd, costUnknownJobs, tookOver: owner.tookOver };
  } finally { owner.release(); }
}
