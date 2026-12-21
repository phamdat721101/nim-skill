import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { batchIdFor, parseBatchSpec, parseJobSpec, resolveHarnessdConfig, validateDag, HarnessError } from '../src/jobs/schema.js';
import { JobCatalog } from '../src/jobs/catalog.js';
import { tryAcquireLock, isPidAlive } from '../src/security/file-lock.js';

describe('nim-harness schema', () => {
  it('absent harnessd block is off (null), present block is fully defaulted', () => {
    expect(resolveHarnessdConfig(undefined)).toBeNull();
    const cfg = resolveHarnessdConfig({})!;
    expect(cfg).toMatchObject({ stateDir: '.nim/harness', isolation: 'local', maxParallelJobs: 4, tailLines: 15 });
    expect(cfg.guards).toMatchObject({ enforcePathScope: true, requireExitZero: true, blockSecrets: true });
    expect(() => resolveHarnessdConfig({ bogus: 1 })).toThrow();
  });

  it('assigns deterministic ids and rejects ambiguous commands', () => {
    const a = parseJobSpec({ shell: 'echo hi' }), b = parseJobSpec({ shell: 'echo hi' });
    expect(a.id).toMatch(/^j_[0-9a-f]{8}$/);
    expect(a.id).toBe(b.id);
    expect(() => parseJobSpec({ shell: 'x', argv: ['y'] })).toThrow(HarnessError);
    expect(() => parseJobSpec({ shell: 'x', allowedPaths: ['../etc'] })).toThrow(/safe relative path/);
  });

  it('EDGE-04 boundary: rejects cycles, unknown deps, duplicate ids and empty batches', () => {
    const j = (id: string, dependsOn: string[] = []) => parseJobSpec({ id, shell: 'true', dependsOn });
    expect(() => validateDag([j('a', ['b']), j('b', ['a'])])).toThrow(/cycle/);
    expect(() => validateDag([j('a', ['zz'])])).toThrow(/unknown job/);
    expect(() => validateDag([j('a'), j('a')])).toThrow(/Duplicate/);
    expect(() => parseBatchSpec({ version: 1, jobs: [] })).toThrow(/no jobs/);
    expect(validateDag([j('c', ['b']), j('b', ['a']), j('a')]).map((x) => x.id)).toEqual(['a', 'b', 'c']);
  });

  it('batch id binds root and resolved base (A4)', () => {
    const jobs = [parseJobSpec({ id: 'a', shell: 'true' })];
    expect(batchIdFor('/r', { base: 'sha1', jobs })).not.toBe(batchIdFor('/r', { base: 'sha2', jobs }));
  });
});

describe('nim-harness catalog + lock', () => {
  it('persists batch/job state atomically and appends ordered events', () => {
    const root = mkdtempSync(join(tmpdir(), 'nimh-cat-'));
    const c = new JobCatalog(root, '.nim/harness');
    c.saveBatch({ batchId: 'b_1', createdAt: 'now', root, base: 'HEAD', concurrency: 1, jobs: ['a'], specs: {}, status: 'RUNNING' });
    c.saveJob({ jobId: 'a', batchId: 'b_1', specHash: 'h', status: 'QUEUED', attempt: 0, tail: [] });
    expect(c.readJob('b_1', 'a')?.status).toBe('QUEUED');
    expect(c.findJob('a')?.batchId).toBe('b_1');
    c.appendEvent('b_1', 'a', 'queued'); c.appendEvent('b_1', 'a', 'started');
    expect(c.readEvents('b_1').map((e) => e.seq)).toEqual([1, 2]);
    expect(c.readEvents('b_1', 1).map((e) => e.type)).toEqual(['started']);
    expect(() => c.jobDir('b_1', '../x')).toThrow(/Unsafe/);
  });

  it('EDGE-03 state: a live owner blocks, a dead owner is taken over automatically', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nimh-lock-'));
    const first = tryAcquireLock(join(dir, 'owner.lock'))!;
    expect(first).not.toBeNull();
    expect(tryAcquireLock(join(dir, 'owner.lock'))).toBeNull();
    first.release();
    // Simulate a crashed owner: write a lock for a pid that has exited.
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
    const pid = Number(dead.stdout);
    expect(isPidAlive(pid)).toBe(false);
    const held = tryAcquireLock(join(dir, 'owner.lock'))!;
    held.release();
    writeFileSync(join(dir, 'owner.lock'), JSON.stringify({ pid, host: hostname(), nonce: 'x', at: 'now' }));
    const taken = tryAcquireLock(join(dir, 'owner.lock'));
    expect(taken?.tookOver).toBe(true);
  });

  it('receipts are hash-chained with monotonic sequence', () => {
    const c = new JobCatalog(mkdtempSync(join(tmpdir(), 'nimh-rc-')), '.nim/harness');
    const mk = (prev: { receiptHash: string } | undefined, sequence: number, jobId: string) => ({ schemaVersion: 1 as const, sequence, previousReceiptHash: prev?.receiptHash ?? null, jobId, batchId: 'b_1', specHash: 's', baseSha: 'b', parentSha: 'b', treeSha: 't', diffHash: 'd', changedFiles: [], checks: [], preCommitHash: 'p', commitSha: 'c', createdAt: 'now', receiptHash: 'r' + sequence });
    c.appendReceipt((p, s) => mk(p, s, 'a'));
    const second = c.appendReceipt((p, s) => mk(p, s, 'b'));
    expect(second).toMatchObject({ sequence: 2, previousReceiptHash: 'r1' });
  });
});
