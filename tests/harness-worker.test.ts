import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { runProcess, runCapture, buildTail } from '../src/jobs/worker.js';
import { scrubbedEnv, isCredentialName, credentialValues } from '../src/guard/credentials.js';
import { isPidAlive } from '../src/security/file-lock.js';
import { worktreeIsolation, remoteIsolation, branchFor } from '../src/jobs/isolation.js';
import { changedPaths } from '../src/jobs/git.js';
import { gitRepo } from './harness-helpers.js';

const files = (d: string) => ({ stdout: join(d, 'out.log'), stderr: join(d, 'err.log') });

describe('nim-harness worker', () => {
  it('runs a command, records exit code, and writes logs to files', async () => {
    const d = mkdtempSync(join(tmpdir(), 'nimh-w-'));
    const r = await runProcess({ shell: 'echo hello; echo boom >&2; exit 3', cwd: d, env: { PATH: process.env.PATH! }, timeoutMs: 10_000 }, files(d));
    expect(r.exitCode).toBe(3);
    expect(readFileSync(join(d, 'out.log'), 'utf8')).toContain('hello');
  });

  it('EDGE-02 timeout kills the whole process group, including grandchildren', async () => {
    const d = mkdtempSync(join(tmpdir(), 'nimh-t-'));
    const pidFile = join(d, 'grandchild.pid');
    const r = await runProcess({ shell: `sh -c 'echo $$ > ${pidFile}; sleep 30' & wait`, cwd: d, env: { PATH: process.env.PATH! }, timeoutMs: 400 }, files(d));
    expect(r.timedOut).toBe(true);
    await new Promise((res) => setTimeout(res, 300));
    const gpid = Number(readFileSync(pidFile, 'utf8'));
    expect(isPidAlive(gpid)).toBe(false);
  });

  it('tail falls back to last N lines when no error marker exists, and is redacted', () => {
    const d = mkdtempSync(join(tmpdir(), 'nimh-tail-'));
    writeFileSync(join(d, 'out.log'), Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n') + '\ntoken=supersecretvalue\n');
    writeFileSync(join(d, 'err.log'), '');
    const tail = buildTail(files(d), 15, 30_000);
    expect(tail).toHaveLength(15);
    expect(tail.join('\n')).not.toContain('supersecretvalue');
    writeFileSync(join(d, 'err.log'), 'noise\nERROR: compile failed at x.ts\nmore\n');
    expect(buildTail(files(d), 15, 30_000).join('\n')).toContain('ERROR: compile failed');
  });

  it('runCapture is async, cwd-aware and bounded', async () => {
    const d = mkdtempSync(join(tmpdir(), 'nimh-cap-'));
    writeFileSync(join(d, 'marker'), 'x');
    expect((await runCapture('test -f marker', { cwd: d, env: { PATH: process.env.PATH! }, timeoutMs: 5000 })).ok).toBe(true);
    const slow = await runCapture('sleep 5', { cwd: d, env: { PATH: process.env.PATH! }, timeoutMs: 200 });
    expect(slow).toMatchObject({ ok: false, detail: expect.stringContaining('timed out') });
  });
});

describe('nim-harness credentials + isolation', () => {
  it('never forwards credential-named variables; detects *_API_KEY names', () => {
    expect(isCredentialName('FAKE_API_KEY')).toBe(true);
    expect(isCredentialName('GITHUB_TOKEN')).toBe(true);
    expect(isCredentialName('PATH')).toBe(false);
    const env = scrubbedEnv({ PATH: '/bin', FAKE_API_KEY: 'abcdefgh123', FOO: 'x' }, ['FOO', 'FAKE_API_KEY']);
    expect(env).toEqual({ PATH: '/bin', FOO: 'x' });
    expect(credentialValues({ FAKE_API_KEY: 'abcdefgh123', SHORT_TOKEN: 'x' })).toEqual([{ name: 'FAKE_API_KEY', value: 'abcdefgh123' }]);
  });

  it('creates idempotent per-job worktrees on nim/<batch>/<job> and reports untracked files', () => {
    const root = gitRepo();
    const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const ctx = { root, batchId: 'b_1', jobId: 'j_a', baseSha: base, worktreeRoot: '.nim/harness/worktrees' };
    const p1 = worktreeIsolation.prepare(ctx);
    writeFileSync(join(p1.cwd, 'new.txt'), 'x');
    const p2 = worktreeIsolation.prepare(ctx); // re-run after interruption: stale worktree replaced
    expect(p2.worktree?.branch).toBe(branchFor('b_1', 'j_a'));
    expect(existsSync(join(p2.cwd, 'new.txt'))).toBe(false);
    writeFileSync(join(p2.cwd, 'u.txt'), 'x');
    expect(changedPaths(p2.cwd)).toEqual(['u.txt']);
    expect(() => remoteIsolation.prepare(ctx)).toThrow(/contract stub/);
  });
});
