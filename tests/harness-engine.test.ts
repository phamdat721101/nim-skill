import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, symlinkSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { engine, gitOut, gitRepo } from './harness-helpers.js';
import { verifyReceipt } from '../src/jobs/gate.js';
import { classifyRefusal } from '../src/guard/refusal.js';
import { routeJob } from '../src/jobs/router.js';
import { parseJobSpec, resolveHarnessdConfig } from '../src/jobs/schema.js';
import { estimateTokens } from '../src/tokens.js';

describe('nim-harness scheduler (in-process)', () => {
  it('runs a DAG, blocks dependents of failures, and resumes idempotently', async () => {
    const root = gitRepo();
    const e = engine(root);
    const dag = { version: 1, jobs: [
      { id: 'a', shell: 'echo a > a.out' },
      { id: 'b', shell: 'test -f fixed.marker || { echo "ERROR: not fixed" >&2; exit 2; }' },
      { id: 'c', shell: 'echo c', dependsOn: ['b'] },
    ] };
    const h1 = await e.submit(dag, 'inline');
    expect(h1.status).toBe('DONE');
    const s1 = e.status(h1.batch_id);
    expect(s1).toMatchObject({ a: 'PASSED', b: 'FAILED', c: 'BLOCKED', status: 'DONE' });
    expect(e.tail('b').lines.join('\n')).toContain('ERROR: not fixed');
    writeFileSync(join(root, 'fixed.marker'), '');
    const h2 = await e.submit(dag, 'inline');
    expect(h2).toMatchObject({ batch_id: h1.batch_id, resumed: true, skipped: ['a'] });
    expect(e.status(h1.batch_id)).toMatchObject({ a: 'PASSED', b: 'PASSED', c: 'PASSED' });
    expect(e.catalog.readJob(h1.batch_id, 'a')!.attempt).toBe(1);
    expect(e.catalog.readJob(h1.batch_id, 'b')!.attempt).toBe(2);
    expect(e.events(h1.batch_id).some((ev) => ev.type === 'requeued')).toBe(true);
  });

  it('pauses on max-duration and max-cost; unknown cost is reported, not counted as $0', async () => {
    const root = gitRepo();
    const e = engine(root);
    const slow = await e.submit({ version: 1, maxDurationMs: 300, jobs: [{ id: 's', shell: 'sleep 5' }] }, 'inline');
    expect(slow.status).toBe('PAUSED');
    expect(e.status(slow.batch_id)).toMatchObject({ s: 'QUEUED', reason: 'max-duration' });
    const cost = await e.submit({ version: 1, maxCostUsd: 1, concurrency: 1, jobs: [
      { id: 'x', shell: 'echo \'{"usd":5,"tokens":100}\' > "$NIM_JOB_COST_FILE"' }, { id: 'y', shell: 'true' },
    ] }, 'inline');
    expect(cost.status).toBe('PAUSED');
    expect(e.status(cost.batch_id)).toMatchObject({ x: 'PASSED', y: 'QUEUED', reason: 'max-cost' });
  });

  it('retries transient failures once and classifies refusals deterministically', async () => {
    const root = gitRepo();
    const e = engine(root);
    const h = await e.submit({ version: 1, jobs: [
      { id: 't', shell: '[ "$NIM_JOB_ATTEMPT" = "2" ] || { echo "ECONNRESET: socket hang up" >&2; exit 1; }' },
      { id: 'r', kind: 'agent', shell: 'echo "I cannot help with that request."' },
    ] }, 'inline');
    expect(e.status(h.batch_id)).toMatchObject({ t: 'PASSED', r: 'REFUSED' });
    expect(e.catalog.readJob(h.batch_id, 't')!.attempt).toBe(2);
    expect(classifyRefusal(['I cannot help with that'], 2).detected).toBe(false);
  });

  it('routes by complexity and never leaks credential env vars into jobs', async () => {
    const cfg = resolveHarnessdConfig({ router: { tiers: { fast: 'small', frontier: 'big' }, highFileCount: 2 } })!;
    expect(routeJob(parseJobSpec({ shell: 'x', inputs: { files: ['a', 'b'] } }), cfg)).toMatchObject({ tier: 'frontier', model: 'big' });
    expect(routeJob(parseJobSpec({ shell: 'x' }), cfg).tier).toBe('fast');
    const root = gitRepo();
    const e = engine(root, {}, { env: { PATH: process.env.PATH, FAKE_API_KEY: 'sk-live-abcdef123456' } });
    const h = await e.submit({ version: 1, jobs: [{ id: 'leak', shell: 'test -z "$FAKE_API_KEY" && echo "tier=$NIM_MODEL_TIER"', env: ['FAKE_API_KEY'] }] }, 'inline');
    expect(e.status(h.batch_id)).toMatchObject({ leak: 'PASSED' });
  });
});

describe('nim-harness commit gate, receipts, revalidate and merge (git-worktree)', () => {
  const wt = { isolation: 'git-worktree' };

  it('blocks out-of-scope untracked files, leaked credential values, symlink escapes and failing verify', async () => {
    const root = gitRepo();
    const e = engine(root, wt, { env: { PATH: process.env.PATH, FAKE_API_KEY: 'sk-live-abcdef123456' } });
    const h = await e.submit({ version: 1, jobs: [
      { id: 'scope', shell: 'mkdir -p src && echo ok > src/a.ts && echo x > outside.txt', allowedPaths: ['src/**'] },
      { id: 'leak', shell: 'mkdir -p src && echo "const k = \\"sk-live-abcdef123456\\"" > src/k.ts', allowedPaths: ['src/**'] },
      { id: 'link', shell: 'mkdir -p src && ln -s /etc/hosts src/h', allowedPaths: ['src/**'] },
      { id: 'verify', shell: 'mkdir -p src && echo ok > src/v.ts', allowedPaths: ['src/**'], verify: ['test -f src/does-not-exist.ts'] },
    ] }, 'inline');
    const blocked = async (job: string) => { const r = await e.commit(job, 'feat: x'); expect(r.committed).toBe(false); return r.blocked!.map((c) => c.name); };
    expect(await blocked('scope')).toContain('scope');
    expect(await blocked('leak')).toContain('secrets');
    expect(await blocked('link')).toContain('secrets');
    expect(await blocked('verify')).toContain('verify:test -f src/does-not-exist.ts');
    expect(e.status(h.batch_id)).toMatchObject({ scope: 'PASSED' }); // gate failures never lose the job's work
  });

  it('commits a clean job with a receipt bound to trailer, tree and parent; revalidates and merges', async () => {
    const root = gitRepo();
    const e = engine(root, { ...wt, verificationCommands: ['test -f README.md'] });
    const h = await e.submit({ version: 1, jobs: [
      { id: 'one', shell: 'echo one > one.txt', allowedPaths: ['one.txt'] },
      { id: 'two', shell: 'echo two > two.txt', allowedPaths: ['two.txt'] },
    ] }, 'inline');
    const c1 = await e.commit('one', 'feat: one');
    expect(c1.committed).toBe(true);
    expect(verifyReceipt(root, c1.receipt!)).toEqual({ valid: true, problems: [] });
    expect(gitOut(root, 'log', '-1', '--format=%B', c1.sha!)).toContain(`Nim-Receipt: ${c1.receipt!.preCommitHash}`);
    expect(verifyReceipt(root, { ...c1.receipt!, treeSha: 'f'.repeat(40) }).valid).toBe(false);
    const c2 = await e.commit('two', 'feat: two');
    expect(c2.receipt).toMatchObject({ sequence: 2, previousReceiptHash: c1.receipt!.receiptHash });
    expect((await e.revalidate(h.batch_id)).map((r) => r.verdict)).toEqual(['true-positive', 'true-positive']);
    const m = await e.merge(h.batch_id, true);
    expect(m).toMatchObject({ merged: ['one', 'two'], fastForwarded: true, pruned: ['one', 'two'] });
    expect(readFileSync(join(root, 'two.txt'), 'utf8')).toBe('two\n');
    expect(gitOut(root, 'worktree', 'list').split('\n')).toHaveLength(1);
  });

  it('EDGE-05 rollback: a merge conflict or failed post-merge verify stops the queue and keeps the branch', async () => {
    // These jobs have no verify command, which the gate refuses unless the owner says so.
    const unverified = { ...wt, guards: { requireExitZero: false } };
    const root = gitRepo({ 'shared.txt': 'base\n' });
    const e = engine(root, unverified);
    const h = await e.submit({ version: 1, jobs: [
      { id: 'p', shell: 'echo p > shared.txt', allowedPaths: ['shared.txt'] },
      { id: 'q', shell: 'echo q > shared.txt', allowedPaths: ['shared.txt'] },
    ] }, 'inline');
    await e.commit('p', 'p'); await e.commit('q', 'q');
    const m = await e.merge(h.batch_id);
    expect(m.merged).toEqual(['p']);
    expect(m.stoppedAt).toMatchObject({ jobId: 'q', reason: 'merge conflict' });
    expect(m.fastForwarded).toBe(false);
    expect(gitOut(root, 'rev-parse', '--verify', `nim/${h.batch_id}/q`)).toMatch(/^[0-9a-f]{40}$/);
    expect(readFileSync(join(root, 'shared.txt'), 'utf8')).toBe('base\n'); // user checkout untouched

    // Semantic conflict: each job passes alone, but b's verify fails once a is merged.
    const root2 = gitRepo();
    const e2 = engine(root2, unverified);
    const h2 = await e2.submit({ version: 1, jobs: [
      { id: 'a', shell: 'echo a > a.txt', allowedPaths: ['a.txt'] },
      { id: 'b', shell: 'echo b > b.txt', allowedPaths: ['b.txt'], verify: ['test ! -f a.txt'] },
    ] }, 'inline');
    await e2.commit('a', 'a'); await e2.commit('b', 'b');
    const m2 = await e2.merge(h2.batch_id);
    expect(m2.merged).toEqual(['a']);
    expect(m2.stoppedAt).toMatchObject({ jobId: 'b', reason: 'post-merge verification failed' });
    const tip = gitOut(root2, 'rev-parse', `nim/${h2.batch_id}/integration`);
    expect(gitOut(root2, 'ls-tree', '--name-only', tip)).not.toContain('b.txt'); // rolled back
    expect(e2.status(h2.batch_id)).toMatchObject({ a: 'MERGED', b: 'COMMITTED' });
  });
});

describe('nim-harness context + memory loop', () => {
  const knowledge = { root: '.nim-memory', projectId: 'test', graph: {}, learning: {} };

  it('pins the Tier-0 prefix across memory writes and keeps each tail ≤400 tokens', async () => {
    const root = gitRepo({ 'AGENTS.md': '# Rules\nBe precise.\n' });
    const e = engine(root, {}, { knowledge });
    const hashes: string[] = [];
    for (let i = 0; i < 5; i++) {
      const c = await e.ctx('auth middleware refresh token', ['AGENTS.md'], { session: 's1' });
      hashes.push(c.prefixHash);
      expect(c.tokens).toBeLessThanOrEqual(400);
      expect(estimateTokens(c.xml)).toBe(c.tokens);
      await e.submit({ version: 1, jobs: [{ id: `w${i}`, shell: `echo turn ${i}` }] }, 'inline'); // memory grows between turns
    }
    expect(new Set(hashes).size).toBe(1);
  });

  it('failure → cited provisional lesson + 1-hop edge → ctx retrieval → consolidation drafts SKILL.md', async () => {
    const root = gitRepo();
    const e = engine(root, {}, { knowledge });
    const dag = { version: 1, jobs: [{ id: 'build', shell: 'test -f ok.marker || { echo "ERR_TOKEN_REFRESH: refresh token rotation missing" >&2; exit 2; }' }] };
    const h = await e.submit(dag, 'inline');
    expect(e.status(h.batch_id)).toMatchObject({ build: 'FAILED' });
    writeFileSync(join(root, 'ok.marker'), '');
    await e.submit(dag, 'inline');
    const records = (e as unknown as { jobMemory(): { helper: { store: { snapshot(): { records: Array<{ id: string; kind: string; status: string }> } } } } }).jobMemory().helper.store.snapshot().records;
    const lesson = records.find((r) => r.kind === 'lesson')!;
    expect(lesson).toMatchObject({ id: 'lesson-build', status: 'provisional' });
    expect(records.some((r) => r.kind === 'relationship' && r.status === 'provisional')).toBe(true);
    const c = await e.ctx('ERR_TOKEN_REFRESH refresh token rotation missing build', []);
    expect(c.memoryIds).toContain('lesson-build');
    expect(c.xml).toContain('status="provisional"');

    const five = await e.submit({ version: 1, concurrency: 1, jobs: [1, 2, 3, 4, 5].map((n) => ({ id: `s${n}`, shell: `echo step ${n}` })) }, 'inline');
    const r = await e.consolidate(five.batch_id);
    expect(r).toMatchObject({ status: 'DRAFTED', committed: true });
    const drafts = join(root, '.nim-memory', 'skills', 'drafts');
    expect(existsSync(drafts) && readdirSync(drafts).length).toBeTruthy();
    expect(records.every((x) => x.status !== 'active' || x.kind === 'source' || x.kind === 'episode')).toBe(true); // nothing auto-approved
  });
});
