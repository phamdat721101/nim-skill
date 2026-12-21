/**
 * src/jobs/catalog.ts — file-backed, resumable nim-harness state (PRD 31, A2/A3).
 *   <stateDir>/batches/<batchId>/batch.json
 *   <stateDir>/batches/<batchId>/owner.lock            (scheduler ownership)
 *   <stateDir>/batches/<batchId>/jobs/<jobId>/{state.json,events.jsonl,stdout.log,stderr.log}
 *   <stateDir>/receipts/<seq12>-<jobId>.json            (hash-chained)
 * Every JSON write is atomic (durable temp file + rename); events are append-only.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeDurable } from '../knowledge/store.js';
import { tryAcquireLock, type HeldLock } from '../security/file-lock.js';
import { batchRecordSchema, HarnessError, jobReceiptSchema, jobStateSchema, type BatchRecord, type JobEvent, type JobReceipt, type JobState } from './schema.js';

const SAFE_ID = /^[a-z][a-z0-9_-]{0,63}$/;
function assertId(id: string): string {
  if (!SAFE_ID.test(id)) throw new HarnessError('INVALID_INPUT', `Unsafe identifier: ${JSON.stringify(id)}`);
  return id;
}

export class JobCatalog {
  readonly dir: string;
  constructor(readonly root: string, stateDir: string) { this.dir = resolve(root, stateDir); }

  path(...parts: string[]): string { return join(this.dir, ...parts); }
  batchDir(batchId: string): string { return this.path('batches', assertId(batchId)); }
  jobDir(batchId: string, jobId: string): string { return join(this.batchDir(batchId), 'jobs', assertId(jobId)); }

  /**
   * Atomic (temp + rename) but not fsync'd: job/batch state must survive process
   * crashes (resume), which rename guarantees; receipts use fsync'd writeDurable.
   */
  writeJson(file: string, value: unknown): void {
    const tmp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    try { renameSync(tmp, file); } catch (e) { rmSync(tmp, { force: true }); throw e; }
  }
  private readJson(file: string): unknown | null {
    if (!existsSync(file)) return null;
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch { throw new HarnessError('CONFLICT', `Corrupt harness state file ${file}`); }
  }

  readBatch(batchId: string): BatchRecord | null {
    const raw = this.readJson(join(this.batchDir(batchId), 'batch.json'));
    return raw === null ? null : batchRecordSchema.parse(raw);
  }
  saveBatch(record: BatchRecord): void {
    mkdirSync(this.batchDir(record.batchId), { recursive: true });
    this.writeJson(join(this.batchDir(record.batchId), 'batch.json'), batchRecordSchema.parse(record));
  }
  listBatches(): string[] {
    const d = this.path('batches');
    return existsSync(d) ? readdirSync(d).filter((n) => SAFE_ID.test(n)).sort() : [];
  }

  readJob(batchId: string, jobId: string): JobState | null {
    const raw = this.readJson(join(this.jobDir(batchId, jobId), 'state.json'));
    return raw === null ? null : jobStateSchema.parse(raw);
  }
  saveJob(state: JobState): void {
    const dir = this.jobDir(state.batchId, state.jobId);
    mkdirSync(dir, { recursive: true });
    this.writeJson(join(dir, 'state.json'), jobStateSchema.parse(state));
  }
  /** Locate the batch holding `jobId` (newest batch wins) when the caller omits it. */
  findJob(jobId: string): JobState | null {
    for (const b of this.listBatches().reverse()) { const s = this.readJob(b, jobId); if (s) return s; }
    return null;
  }

  appendEvent(batchId: string, jobId: string, type: string, data?: Record<string, unknown>): JobEvent {
    const file = join(this.batchDir(batchId), 'events.jsonl');
    mkdirSync(this.batchDir(batchId), { recursive: true });
    const seq = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length + 1 : 1;
    const event: JobEvent = { seq, at: new Date().toISOString(), jobId, type, ...(data ? { data } : {}) };
    appendFileSync(file, JSON.stringify(event) + '\n', { mode: 0o600 });
    return event;
  }
  readEvents(batchId: string, afterSeq = 0): JobEvent[] {
    const file = join(this.batchDir(batchId), 'events.jsonl');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as JobEvent).filter((e) => e.seq > afterSeq);
  }

  /** Scheduler ownership: a dead owner on this host is taken over automatically (A2). */
  acquireBatchOwner(batchId: string): HeldLock | null {
    return tryAcquireLock(join(this.batchDir(batchId), 'owner.lock'));
  }

  receipts(): JobReceipt[] {
    const d = this.path('receipts');
    if (!existsSync(d)) return [];
    return readdirSync(d).filter((n) => n.endsWith('.json')).sort().map((n) => jobReceiptSchema.parse(JSON.parse(readFileSync(join(d, n), 'utf8'))));
  }
  /** Append a receipt under the receipts lock so sequence numbers never collide. */
  appendReceipt(build: (previous: JobReceipt | undefined, sequence: number) => JobReceipt): JobReceipt {
    const lock = tryAcquireLock(this.path('receipts.lock'));
    if (!lock) throw new HarnessError('LOCKED', 'Receipt writer is busy; retry');
    try {
      const prior = this.receipts();
      const receipt = jobReceiptSchema.parse(build(prior.at(-1), prior.length + 1));
      writeDurable(this.path('receipts', `${String(receipt.sequence).padStart(12, '0')}-${receipt.jobId}.json`), JSON.stringify(receipt, null, 2) + '\n');
      return receipt;
    } finally { lock.release(); }
  }
}
