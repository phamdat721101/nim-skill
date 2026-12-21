/**
 * src/jobs/engine.ts — the single nim-harness engine (PRD 31): every transport
 * (CLI in-process, harnessd HTTP) calls these methods, so behavior is identical.
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadNimJson } from '../config.js';
import { assembleTurnContext, type TurnContext } from '../knowledge/turn-context.js';
import { readLockOwner, isPidAlive } from '../security/file-lock.js';
import { JobCatalog } from './catalog.js';
import { git, isGitRepo } from './git.js';
import { commitJob, runVerify, verifyCommandsFor, type CommitOutcome } from './gate.js';
import { createJobMemory, type JobMemory } from './memory.js';
import { mergeBatch, type MergeOutcome } from './merge.js';
import { fanOut, loadPlugin, scanCandidates } from './prefilter.js';
import { jobFiles, runBatch, type BatchOutcome } from './scheduler.js';
import { batchIdFor, DONE_STATUSES, HarnessError, parseBatchSpec, parseJobSpec, revalidateVerdictSchema, specHashOf, type BatchRecord, type HarnessdConfig, type JobSpec, type JobState } from './schema.js';
import { removeWorktree } from './isolation.js';
import { runCapture } from './worker.js';
import { scrubbedEnv } from '../guard/credentials.js';

export type LaunchMode = 'detached' | 'inline' | 'background';
export interface SubmitHandle { batch_id: string; jobs: string[]; status: 'RUNNING' | 'DONE' | 'PAUSED'; resumed: boolean; skipped: string[] }

/** Absolute path of the bundled SKILL.md, surfaced in setup errors (deepsec pattern). */
export function bundledSkillDoc(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '..', '..', 'skills', 'nim-harness', 'SKILL.md');
}

export class HarnessEngine {
  readonly catalog: JobCatalog;
  private memory: JobMemory | null | undefined;
  private readonly background = new Map<string, Promise<BatchOutcome>>();
  constructor(readonly root: string, readonly cfg: HarnessdConfig, private readonly env: NodeJS.ProcessEnv = process.env) {
    this.catalog = new JobCatalog(root, cfg.stateDir);
  }

  private jobMemory(): JobMemory | null {
    if (this.memory === undefined) {
      const knowledge = this.cfg.memory.captureEpisodes ? (loadNimJson(this.root).knowledge ?? undefined) : undefined;
      this.memory = createJobMemory(this.root, knowledge || undefined, this.catalog.path('memory-evidence'));
    }
    return this.memory;
  }

  /** Validate + persist a batch (idempotent: same root/base/specs ⇒ same batch id), then launch it. */
  async submit(raw: unknown, mode: LaunchMode = 'detached'): Promise<SubmitHandle> {
    const obj = (raw ?? {}) as { prefilter?: { plugins: string[]; fanOut: { template: Record<string, unknown>; groupSize?: number } }; base?: string };
    let extra: JobSpec[] = [];
    if (obj.prefilter) {
      const plugins = [...obj.prefilter.plugins, ...this.cfg.prefilterPlugins].map((p) => loadPlugin(this.root, p));
      extra = fanOut(scanCandidates(this.root, plugins), obj.prefilter.fanOut.template, obj.prefilter.fanOut.groupSize ?? 1);
    }
    const spec = parseBatchSpec(raw, extra);
    // One git spawn (≈15ms on macOS) resolves both "is this a repo" and the base SHA (A4/A22).
    const baseSha = git(this.root, ['rev-parse', '--verify', '--quiet', `${spec.base}^{commit}`], { allowFail: true }) || undefined;
    if (!baseSha && this.cfg.isolation === 'git-worktree') throw new HarnessError('INVALID_INPUT', `isolation "git-worktree" needs a git repository with base "${spec.base}". Docs: ${bundledSkillDoc()}`);
    const batchId = batchIdFor(this.root, { base: baseSha ?? spec.base, jobs: spec.jobs });
    const existing = this.catalog.readBatch(batchId);
    const skipped: string[] = [];
    const record: BatchRecord = existing ?? {
      batchId, createdAt: new Date().toISOString(), root: this.root, base: spec.base, ...(baseSha ? { baseSha } : {}),
      concurrency: spec.concurrency ?? this.cfg.maxParallelJobs, maxCostUsd: spec.maxCostUsd ?? this.cfg.maxCostUsd, maxDurationMs: spec.maxDurationMs ?? this.cfg.maxDurationMs,
      jobs: spec.jobs.map((j) => j.id), specs: Object.fromEntries(spec.jobs.map((j) => [j.id, j])), status: 'RUNNING',
    };
    for (const j of spec.jobs) {
      const specHash = specHashOf({ spec: j, baseSha: baseSha ?? null }); // A4
      const prior = this.catalog.readJob(batchId, j.id);
      if (prior && DONE_STATUSES.has(prior.status) && prior.specHash === specHash) { skipped.push(j.id); continue; }
      if (!prior) { this.catalog.saveJob({ jobId: j.id, batchId, specHash, status: 'QUEUED', attempt: 0, tail: [] }); this.catalog.appendEvent(batchId, j.id, 'queued'); }
    }
    this.catalog.saveBatch({ ...record, status: 'RUNNING' });
    if (skipped.length === spec.jobs.length) { const b = this.catalog.readBatch(batchId)!; b.status = 'DONE'; this.catalog.saveBatch(b); return { batch_id: batchId, jobs: record.jobs, status: 'DONE', resumed: Boolean(existing), skipped }; }
    if (mode === 'inline') { const out = await this.runBatch(batchId); return { batch_id: batchId, jobs: record.jobs, status: out.batch.status === 'DONE' ? 'DONE' : 'PAUSED', resumed: Boolean(existing), skipped }; }
    if (mode === 'background') { this.startBackground(batchId); }
    else this.spawnDetached(batchId);
    return { batch_id: batchId, jobs: record.jobs, status: 'RUNNING', resumed: Boolean(existing), skipped };
  }

  /** Single job convenience: a one-job batch. */
  submitJob(raw: unknown, mode: LaunchMode = 'detached'): Promise<SubmitHandle> {
    return this.submit({ version: 1, jobs: [raw] }, mode);
  }

  runBatch(batchId: string, signal?: AbortSignal): Promise<BatchOutcome> {
    const memory = this.jobMemory();
    return runBatch(batchId, {
      catalog: this.catalog, cfg: this.cfg, signal, env: this.env,
      onJobEnd: memory ? (s, spec) => memory.onJobEnd(s, spec) : undefined,
      runInternal: async (spec) => {
        if (spec.kind !== 'consolidate') return { ok: false, detail: `unsupported internal kind ${spec.kind}` };
        const target = (spec.inputs?.files[0] ?? '').replace(/^session:/, '');
        const r = await this.consolidate(target);
        return { ok: r.status !== 'DISABLED', detail: JSON.stringify(r) };
      },
    });
  }

  private startBackground(batchId: string): void {
    if (this.background.has(batchId)) return;
    // Defer so submit() returns the handle before the scheduler's synchronous prelude runs (A22).
    const p = new Promise<void>((r) => setImmediate(r)).then(() => this.runBatch(batchId)).finally(() => this.background.delete(batchId));
    p.catch(() => undefined);
    this.background.set(batchId, p);
  }

  /** Detached scheduler process: survives the calling CLI; same engine code path. */
  private spawnDetached(batchId: string): void {
    const here = fileURLToPath(import.meta.url);
    const isTs = here.endsWith('.ts');
    const cli = resolve(dirname(here), '..', isTs ? 'cli.ts' : 'cli.js');
    const args = isTs ? ['--import', import.meta.resolve('tsx'), cli] : [cli];
    // Worker diagnostics go to a 0600 per-batch log, never the caller's terminal.
    const log = openSync(join(this.catalog.batchDir(batchId), 'worker.log'), 'a', 0o600);
    const child = spawn(process.execPath, [...args, 'harness', 'worker', '--batch', batchId, '--root', this.root], { cwd: this.root, detached: true, stdio: ['ignore', log, log], env: this.env });
    closeSync(log);
    child.unref();
    // Until the worker takes owner.lock, its pid is what proves the batch is live.
    const b = this.catalog.readBatch(batchId);
    if (b && child.pid) this.catalog.saveBatch({ ...b, launcherPid: child.pid });
  }

  /** Compact status digest (0 raw logs). Accepts a batch id or a job id. */
  status(id: string): Record<string, unknown> {
    const batch = this.catalog.listBatches().includes(id) ? this.catalog.readBatch(id) : null;
    if (batch) {
      const out: Record<string, unknown> = { batch_id: id, status: batch.status };
      const owner = readLockOwner(join(this.catalog.batchDir(id), 'owner.lock'));
      if (batch.status === 'RUNNING' && !(owner && isPidAlive(owner.pid)) && !(batch.launcherPid && isPidAlive(batch.launcherPid)) && !this.background.has(id)) out.status = 'INTERRUPTED';
      if (batch.reason) out.reason = batch.reason;
      for (const j of batch.jobs) out[j] = this.label(this.catalog.readJob(id, j)!);
      return out;
    }
    const s = this.catalog.findJob(id);
    if (!s) throw new HarnessError('NOT_FOUND', `Unknown batch or job ${id}`);
    return { job_id: s.jobId, batch_id: s.batchId, status: this.label(s), attempt: s.attempt, exit_code: s.exitCode ?? null, ...(s.reason ? { reason: s.reason } : {}), ...(s.refusal?.detected ? { refusal: s.refusal } : {}), ...(s.status === 'FAILED' || s.status === 'REFUSED' ? { tail: s.tail } : {}), ...(s.commit ? { commit: s.commit } : {}), ...(s.revalidate ? { revalidate: s.revalidate.verdict } : {}) };
  }

  private label(s: JobState): string {
    if (s.status !== 'RUNNING') return s.status;
    const p = jobFiles(this.catalog, s.batchId, s.jobId).progress;
    const pct = existsSync(p) ? Math.max(0, Math.min(100, Math.round(Number(readFileSync(p, 'utf8').trim())))) : NaN;
    return Number.isFinite(pct) ? `RUNNING(${pct}%)` : 'RUNNING';
  }

  /** Poll until the batch leaves RUNNING or the wait expires. */
  async waitFor(id: string, waitMs: number): Promise<Record<string, unknown>> {
    const until = Date.now() + waitMs;
    for (;;) {
      const s = this.status(id);
      const running = s.status === 'RUNNING' || (typeof s.status === 'string' && s.status.startsWith('RUNNING')) || s.status === 'QUEUED';
      if (!running || Date.now() >= until) return s;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  tail(jobId: string, lines = 15): { job_id: string; status: string; exit_code: number | null; lines: string[] } {
    const s = this.catalog.findJob(jobId);
    if (!s) throw new HarnessError('NOT_FOUND', `Unknown job ${jobId}`);
    return { job_id: jobId, status: s.status, exit_code: s.exitCode ?? null, lines: s.tail.slice(-lines) };
  }

  commit(jobId: string, message: string): Promise<CommitOutcome> {
    const s = this.catalog.findJob(jobId);
    if (!s) throw new HarnessError('NOT_FOUND', `Unknown job ${jobId}`);
    return commitJob(this.catalog, this.cfg, s.batchId, jobId, message, this.env);
  }

  /**
   * Independent verification pass (deepsec `revalidate`): a fresh detached worktree at
   * the job's commit re-runs verify, or a host adapter command returns a verdict JSON.
   */
  async revalidate(id: string): Promise<Array<{ job_id: string; verdict: string; detail?: string }>> {
    if (!this.cfg.guards.revalidate.enabled) throw new HarnessError('DISABLED', 'harnessd.guards.revalidate.enabled is false');
    const batch = this.catalog.listBatches().includes(id) ? this.catalog.readBatch(id) : null;
    const targets = batch ? batch.jobs.map((j) => this.catalog.readJob(batch.batchId, j)!) : [this.catalog.findJob(id)].filter((x): x is JobState => Boolean(x));
    const out: Array<{ job_id: string; verdict: string; detail?: string }> = [];
    for (const s of targets) {
      if (!s.commit) { out.push({ job_id: s.jobId, verdict: 'uncertain', detail: `not committed (${s.status})` }); continue; }
      const spec = this.catalog.readBatch(s.batchId)!.specs[s.jobId] as JobSpec;
      const path = resolve(this.root, this.cfg.worktreeRoot, s.batchId, `_reval-${s.jobId}`);
      removeWorktree(this.root, path);
      git(this.root, ['worktree', 'add', '--detach', path, s.commit.sha]);
      let verdict: 'true-positive' | 'false-positive' | 'fixed' | 'uncertain' = 'uncertain', detail: string | undefined;
      try {
        if (this.cfg.guards.revalidate.command) {
          const env = scrubbedEnv(this.env, [...this.cfg.guards.envPassthrough, ...spec.env], { NIM_JOB_ID: s.jobId, NIM_BATCH_ID: s.batchId, NIM_COMMIT: s.commit.sha });
          const r = await runCapture(this.cfg.guards.revalidate.command, { cwd: path, env, timeoutMs: this.cfg.defaultTimeoutMs, maxChars: 4000 });
          const last = r.detail.split('\n').reverse().find((l) => l.trim().startsWith('{'));
          const parsed = last ? revalidateVerdictSchema.safeParse((() => { try { return JSON.parse(last); } catch { return null; } })()) : null;
          if (parsed?.success) { verdict = parsed.data.verdict; detail = parsed.data.detail; } else detail = 'host adapter returned no valid verdict JSON';
        } else {
          const commands = verifyCommandsFor(spec, this.cfg);
          if (!commands.length) detail = 'no verification commands';
          else {
            const checks = await runVerify(commands, path, this.cfg, spec, this.env);
            const failed = checks.filter((c) => !c.passed);
            verdict = failed.length ? 'false-positive' : 'true-positive';
            detail = failed.map((c) => c.name).join(', ') || undefined;
          }
        }
      } finally { removeWorktree(this.root, path); }
      s.revalidate = { verdict, at: new Date().toISOString(), ...(detail ? { detail: detail.slice(0, 2000) } : {}) };
      this.catalog.saveJob(s); this.catalog.appendEvent(s.batchId, s.jobId, 'revalidated', { verdict });
      out.push({ job_id: s.jobId, verdict, ...(detail ? { detail } : {}) });
    }
    return out;
  }

  merge(batchId: string, prune = false): Promise<MergeOutcome> { return mergeBatch(this.catalog, this.cfg, batchId, { prune, env: this.env }); }

  /** Write a readable md-dir report (index + one file per job). */
  exportReport(batchId: string, outDir: string): { written: string[] } {
    const batch = this.catalog.readBatch(batchId);
    if (!batch) throw new HarnessError('NOT_FOUND', `Unknown batch ${batchId}`);
    const dir = resolve(this.root, outDir); mkdirSync(dir, { recursive: true });
    const written: string[] = [];
    const rows = batch.jobs.map((j) => this.catalog.readJob(batchId, j)!);
    const index = [`# Batch ${batchId}`, '', `- base: ${batch.baseSha ?? batch.base}`, `- status: ${batch.status}`, '', '| job | status | attempt | exit | commit | revalidate |', '|---|---|---|---|---|---|', ...rows.map((s) => `| [${s.jobId}](${s.jobId}.md) | ${s.status} | ${s.attempt} | ${s.exitCode ?? ''} | ${s.commit?.sha.slice(0, 12) ?? ''} | ${s.revalidate?.verdict ?? ''} |`), ''].join('\n');
    writeFileSync(join(dir, 'INDEX.md'), index); written.push('INDEX.md');
    for (const s of rows) {
      const body = [`# ${s.jobId}`, '', '```json', JSON.stringify(batch.specs[s.jobId], null, 2), '```', '', `status: ${s.status}${s.reason ? ` — ${s.reason}` : ''}`, '', '## Tail (redacted)', '', '```', ...s.tail, '```', ''].join('\n');
      writeFileSync(join(dir, `${s.jobId}.md`), body); written.push(`${s.jobId}.md`);
    }
    return { written };
  }

  async ctx(intent: string, files: string[], opts: { session?: string; budget?: number } = {}): Promise<TurnContext> {
    const memory = this.jobMemory();
    const sessionFile = opts.session ? this.catalog.path('sessions', `${opts.session.replace(/[^\w.-]/g, '_')}.json`) : undefined;
    return assembleTurnContext(memory?.helper.store ?? null, { intent, files, workspaceRoot: this.root, sessionFile, budget: opts.budget ?? 400 });
  }

  async consolidate(sessionId: string): Promise<{ status: string; proposalId?: string; committed?: boolean; graduation?: Array<{ lessonId: string; hits: number }> }> {
    const memory = this.jobMemory();
    if (!memory) return { status: 'DISABLED' };
    const r = await memory.consolidate(sessionId);
    return { ...r, graduation: graduationCandidates(memory, this.cfg.memory.graduationThreshold) };
  }

  /** Submit consolidation as an async in-process job (no subprocess, same scheduler). */
  consolidateAsync(sessionId: string, mode: LaunchMode): Promise<SubmitHandle> {
    return this.submit({ version: 1, jobs: [{ kind: 'consolidate', inputs: { files: [`session:${sessionId}`] } }] }, mode);
  }

  /** Ingest a local document into knowledge memory as a cited source (never a rule). */
  async ingest(path: string): Promise<{ status: string; sourceId?: string; receiptHash?: string }> {
    const memory = this.jobMemory();
    if (!memory) return { status: 'DISABLED' };
    const abs = resolve(this.root, path);
    if (!abs.startsWith(this.root + '/') && abs !== this.root) throw new HarnessError('INVALID_INPUT', 'ingest path must be inside the workspace');
    const packet = await memory.helper.ingest(abs);
    if (!packet.proposal) return { status: 'UNCHANGED', sourceId: packet.manifest.id };
    const r = memory.helper.commit(packet.proposal);
    return { status: 'COMMITTED', sourceId: packet.manifest.id, receiptHash: r.receipt.receiptHash };
  }

  events(batchId: string, afterSeq = 0) { return this.catalog.readEvents(batchId, afterSeq); }

  /** Provision .nim/harness, a nim.json harnessd block (if absent) and report the docs path. */
  init(opts: { dryRun?: boolean } = {}): { created: string[]; skillDoc: string; dryRun: boolean } {
    const created: string[] = [];
    const nimJson = resolve(this.root, 'nim.json');
    const current = existsSync(nimJson) ? JSON.parse(readFileSync(nimJson, 'utf8')) as Record<string, unknown> : {};
    if (!current.harnessd) created.push('nim.json#harnessd');
    if (!existsSync(this.catalog.dir)) created.push(this.cfg.stateDir);
    const skillDoc = bundledSkillDoc();
    if (!existsSync(skillDoc)) throw new HarnessError('NOT_FOUND', `Bundled skill doc missing at ${skillDoc}; reinstall nim-skill`);
    if (!opts.dryRun) {
      mkdirSync(this.catalog.dir, { recursive: true });
      if (!current.harnessd) writeFileSync(nimJson, JSON.stringify({ ...current, harnessd: { isolation: isGitRepo(this.root) ? 'git-worktree' : 'local' } }, null, 2) + '\n');
    }
    return { created, skillDoc, dryRun: Boolean(opts.dryRun) };
  }
}

/** Derived code-graduation signal: lessons with ≥ threshold recorded reuse outcomes. */
export function graduationCandidates(memory: JobMemory, threshold: number): Array<{ lessonId: string; hits: number }> {
  const counts = new Map<string, number>();
  for (const r of memory.helper.store.snapshot().records) if (r.kind === 'reuse-outcome') counts.set(r.payload.lesson.id, (counts.get(r.payload.lesson.id) ?? 0) + 1);
  return [...counts].filter(([, n]) => n >= threshold).map(([lessonId, hits]) => ({ lessonId, hits })).sort((a, b) => b.hits - a.hits);
}

/** Construct an engine from a project's nim.json, with the deepsec-style docs pointer on errors. */
export async function engineFor(root: string, env: NodeJS.ProcessEnv = process.env): Promise<HarnessEngine> {
  const { loadHarnessdJson } = await import('../config.js');
  const { resolveHarnessdConfig } = await import('./schema.js');
  const cfg = resolveHarnessdConfig(loadHarnessdJson(root));
  if (!cfg) throw new HarnessError('DISABLED', `nim-harness is off: no "harnessd" block in ${resolve(root, 'nim.json')}. Run \`harness init\`. Docs: ${bundledSkillDoc()}`);
  return new HarnessEngine(root, cfg, env);
}
export { parseJobSpec };
