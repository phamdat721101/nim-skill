/**
 * nim-harness end-to-end through the real CLI process (PRD 31 verification).
 * Source mode by default; set NIM_HARNESS_CLI=/abs/dist/harness-cli.js to run the packaged build.
 */
import { describe, it, expect } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { gitOut, gitRepo } from '../harness-helpers.js';
import { isPidAlive, readLockOwner } from '../../src/security/file-lock.js';

const CLI = process.env.NIM_HARNESS_CLI;
const ARGS = CLI ? [CLI] : ['--import', 'tsx', resolve('src/harness-cli.ts')];
const env = { PATH: process.env.PATH!, HOME: process.env.HOME!, FAKE_API_KEY: 'sk-live-0123456789abcdef' };
function harness(root: string, ...args: string[]): { code: number; json: Record<string, unknown> } {
  const r = spawnSync(process.execPath, [...ARGS, ...args, '--root', root], { cwd: resolve('.'), encoding: 'utf8', env, timeout: 120_000 });
  const line = r.stdout.trim().split('\n').at(-1) ?? '{}';
  return { code: r.status ?? -1, json: JSON.parse(line) as Record<string, unknown> };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | undefined, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting'); await sleep(100); }
}
function project(harnessd: Record<string, unknown>): string {
  const root = gitRepo();
  writeFileSync(join(root, 'nim.json'), JSON.stringify({ harnessd }));
  return root;
}

describe('harness CLI e2e', () => {
  it('TASK-01 oracle: init --dry-run exits 0 and reports the bundled SKILL.md', () => {
    const root = gitRepo();
    const r = harness(root, 'init', '--dry-run');
    expect(r.code).toBe(0);
    expect(String(r.json.skillDoc)).toMatch(/skills\/nim-harness\/SKILL\.md$/);
    expect(existsSync(String(r.json.skillDoc))).toBe(true);
    expect(existsSync(join(root, 'nim.json'))).toBe(false);
  });

  it('TASK-02 oracle / EDGE-03: scheduler SIGKILL mid-run → takeover kills orphans, skips done jobs, requeues the killed one', async () => {
    const root = project({ isolation: 'git-worktree', maxParallelJobs: 3 });
    const pidFile = join(root, '.nim', 'b-sleeper.pid');
    writeFileSync(join(root, 'dag.json'), JSON.stringify({ version: 1, jobs: [
      { id: 'a', shell: 'echo a > a.txt', allowedPaths: ['a.txt'], verify: ['test -f a.txt'] },
      { id: 'b', shell: `if [ "$NIM_JOB_ATTEMPT" = "1" ]; then sh -c 'echo $$ > ${pidFile}; exec sleep 60'; else echo b > b.txt; fi`, allowedPaths: ['b.txt'], verify: ['test -f b.txt'] },
      { id: 'c', shell: 'echo c > c.txt', allowedPaths: ['c.txt'], verify: ['test -f c.txt'], dependsOn: ['a'] },
    ] }));
    const t0 = Date.now();
    const handle = harness(root, 'run', '--async', '--dag', 'dag.json');
    expect(handle.code).toBe(0);
    const batch = String(handle.json.batch_id);
    expect(Date.now() - t0).toBeLessThan(5000); // process spawn incl.; engine submit is benchmarked in harness-daemon.test.ts
    const stateOf = (j: string) => JSON.parse(readFileSync(join(root, '.nim/harness/batches', batch, 'jobs', j, 'state.json'), 'utf8')) as { status: string; attempt: number };
    await until(() => existsSync(pidFile) && stateOf('a').status === 'PASSED' && stateOf('c').status === 'PASSED');
    const owner = readLockOwner(join(root, '.nim/harness/batches', batch, 'owner.lock'))!;
    process.kill(owner.pid, 'SIGKILL'); // crash the scheduler; job b's process group is orphaned
    await until(() => !isPidAlive(owner.pid));
    expect(harness(root, 'status', batch).json.status).toBe('INTERRUPTED');
    const orphan = Number(readFileSync(pidFile, 'utf8'));
    expect(isPidAlive(orphan)).toBe(true);

    const again = harness(root, 'run', '--async', '--dag', 'dag.json');
    expect(again.json).toMatchObject({ batch_id: batch, resumed: true });
    const done = harness(root, 'status', batch, '--wait', '30s');
    expect(done.json).toMatchObject({ status: 'DONE', a: 'PASSED', b: 'PASSED', c: 'PASSED' });
    expect(stateOf('a').attempt).toBe(1);
    expect(stateOf('b').attempt).toBe(2);
    await until(() => !isPidAlive(orphan)); // takeover killed the orphaned group

    // Gate via CLI: commit exit codes, receipts; then merge + prune leaves no stale worktrees.
    for (const j of ['a', 'b', 'c']) expect(harness(root, 'commit', '--job', j, '--msg', `feat: ${j}`).code).toBe(0);
    const merged = harness(root, 'merge', '--batch', batch, '--prune');
    expect(merged.json).toMatchObject({ merged: ['a', 'b', 'c'], fastForwarded: true });
    spawnSync('git', ['worktree', 'prune'], { cwd: root });
    expect(gitOut(root, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('b\n');
  }, 90_000);

  it('gate blocks out-of-scope, leaked credential and failing verify with exit 1', () => {
    const root = project({ isolation: 'git-worktree' });
    writeFileSync(join(root, 'dag.json'), JSON.stringify({ version: 1, jobs: [
      { id: 'scope', shell: 'echo x > outside.txt', allowedPaths: ['src/**'] },
      { id: 'leak', shell: 'mkdir -p src && printf "%s" "$LEAK" > src/k.txt', allowedPaths: ['src/**'], env: ['LEAK'] },
      { id: 'red', shell: 'mkdir -p src && echo x > src/r.txt', allowedPaths: ['src/**'], verify: ['exit 3'] },
    ] }));
    // The leak job can only leak a value it was given: pass it under a non-credential name.
    const r = spawnSync(process.execPath, [...ARGS, 'run', '--dag', 'dag.json', '--root', root], { encoding: 'utf8', env: { ...env, LEAK: env.FAKE_API_KEY } });
    expect(r.status).toBe(0);
    const scope = harness(root, 'commit', '--job', 'scope');
    expect(scope.code).toBe(1);
    expect(JSON.stringify(scope.json.blocked)).toContain('"scope"');
    const leak = harness(root, 'commit', '--job', 'leak');
    expect(leak.code).toBe(1);
    expect(JSON.stringify(leak.json.blocked)).toContain('FAKE_API_KEY');
    const red = harness(root, 'commit', '--job', 'red');
    expect(red.code).toBe(1);
    expect(JSON.stringify(red.json.blocked)).toContain('verify:exit 3');
  }, 60_000);

  it('EDGE-04 boundary: a cyclic DAG is rejected before anything runs (exit 2)', () => {
    const root = project({});
    writeFileSync(join(root, 'dag.json'), JSON.stringify({ version: 1, jobs: [{ id: 'x', shell: 'true', dependsOn: ['y'] }, { id: 'y', shell: 'true', dependsOn: ['x'] }] }));
    const r = harness(root, 'run', '--dag', 'dag.json');
    expect(r.code).toBe(2);
    expect(String((r.json.error as { message: string }).message)).toMatch(/cycle/);
    expect(existsSync(join(root, '.nim/harness/batches'))).toBe(false);
  });

  it('EDGE-01: CLI routes through a running daemon, then falls back in-process after the daemon dies', async () => {
    const root = project({});
    const socket = join(tmpdir(), `nimh-e2e-${process.pid}.sock`);
    const daemon = spawn(process.execPath, [...ARGS, 'serve', '--socket', socket, '--root', root], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    await until(() => existsSync(join(root, '.nim/harness/daemon.json')) || undefined);
    const viaDaemon = harness(root, 'run', '--cmd', 'echo via-daemon', '--id', 'd1');
    expect(viaDaemon.json).toMatchObject({ d1: 'PASSED' });
    const ev = harness(root, 'events', '--batch', String(viaDaemon.json.batch_id));
    expect(Array.isArray(ev.json) ? ev.json : Object.values(ev.json)).not.toHaveLength(0);
    daemon.kill('SIGKILL');
    await until(() => daemon.exitCode !== null || daemon.signalCode !== null || undefined);
    const fallback = harness(root, 'run', '--cmd', 'echo local', '--id', 'd2');
    expect(fallback.code).toBe(0);
    expect(fallback.json).toMatchObject({ d2: 'PASSED' });
  }, 60_000);
});
