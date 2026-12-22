import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PKG_ROOT } from '../src/install.js';

const SKILL = join(PKG_ROOT, 'skills', 'nim-skill');

// macOS can stall process launches for seconds under load (see CHANGELOG 0.19.0),
// so the scenarios run concurrently with a generous time limit.
const exec = (cwd: string, command: string, args: string[]) => new Promise<{ code: number | null; out: string }>((done, fail) => {
  const child = spawn(command, args, { cwd });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { out += chunk; });
  child.on('error', fail);
  child.on('close', (code) => done({ code, out }));
});

interface Sandbox {
  app: string;
  verify: (...args: string[]) => Promise<{ code: number | null; out: string }>;
  commit: (message: string) => Promise<void>;
  write: (file: string, text: string) => void;
}

/** A Git project plus a copy of the skill outside this repo, as an installed skill would be. */
const sandboxed = (body: (box: Sandbox) => Promise<void>) => async () => {
  const work = mkdtempSync(join(tmpdir(), 'vbd-'));
  try {
    const app = join(work, 'app');
    cpSync(SKILL, join(work, 'skill'), { recursive: true });
    await exec(work, 'git', ['init', '-q', app]);
    await body({
      app,
      verify: (...args) => exec(app, process.execPath, [join(work, 'skill', 'scripts', 'verify.mjs'), ...args]),
      commit: async (message) => {
        await exec(app, 'git', ['add', '.']);
        const res = await exec(app, 'git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', message]);
        expect(res.code, res.out).toBe(0);
      },
      write: (file, text) => writeFileSync(join(app, file), text),
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
};

describe.concurrent('nim-skill verify script', { timeout: 120_000 }, () => {
  it('passes only when every check passes', sandboxed(async ({ verify }) => {
    expect(await verify('run', '--cmd', 'exit 0')).toMatchObject({ code: 0, out: expect.stringContaining('VERIFIED: 1 of 1') });
    const mixed = await verify('run', '--cmd', 'exit 0', '--cmd', 'echo broken-here; exit 3');
    expect(mixed.code).toBe(1);
    expect(mixed.out).toContain('NOT VERIFIED: 1 of 2');
    expect(mixed.out).toContain('exit 3');
    expect(mixed.out).toContain('| broken-here');
  }));

  it('never reports a pass when there is nothing to run', sandboxed(async ({ verify, write }) => {
    write('package.json', JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
    expect(await verify('run')).toMatchObject({ code: 2, out: expect.stringContaining('NO CHECKS') });
  }));

  it('detects package.json checks', sandboxed(async ({ verify, write }) => {
    write('package.json', JSON.stringify({ scripts: { lint: 'exit 0', test: 'exit 1' } }));
    const res = await verify('run');
    expect(res.code).toBe(1);
    expect(res.out).toMatch(/PASS {2}npm run lint/);
    expect(res.out).toMatch(/FAIL {2}npm run test/);
  }));

  it('marks a pass stale after tracked, untracked or committed changes', sandboxed(async ({ verify, commit, write }) => {
    expect(await verify('status')).toMatchObject({ code: 1, out: expect.stringContaining('NO RESULT') });
    write('a.txt', 'one');
    await commit('init');
    const change = [() => write('a.txt', 'two'), () => write('new.txt', 'x'), () => commit('next')];
    for (const apply of change) {
      expect((await verify('run', '--cmd', 'exit 0')).code).toBe(0);
      expect(await verify('status')).toMatchObject({ code: 0, out: expect.stringContaining('no files have changed') });
      await apply();
      expect(await verify('status')).toMatchObject({ code: 1, out: expect.stringContaining('STALE') });
    }
  }));

  it('does not turn a failed run into a verified status', sandboxed(async ({ verify }) => {
    await verify('run', '--cmd', 'exit 1');
    expect(await verify('status')).toMatchObject({ code: 1, out: expect.stringContaining('NOT VERIFIED') });
  }));

  it('warns about zero tests, but not about ordinary counts', sandboxed(async ({ verify }) => {
    expect((await verify('run', '--cmd', 'echo "No tests found, exiting with code 0"')).out).toContain('zero tests');
    expect((await verify('run', '--cmd', 'echo "# tests 0"')).out).toContain('zero tests');
    expect((await verify('run', '--cmd', 'echo "Tests: 10 passed, 0 failed"')).out).not.toContain('zero tests');
  }));

  it('lists changed test files', sandboxed(async ({ verify, commit, write }) => {
    write('sum.test.js', 'one');
    await commit('init');
    write('sum.test.js', 'weakened');
    expect((await verify('run', '--cmd', 'exit 0')).out).toContain('sum.test.js');
  }));

  it('stops the whole command on timeout', sandboxed(async ({ verify }) => {
    // A surviving child would hold the output pipe open until this test's own time limit.
    const res = await verify('run', '--timeout', '1', '--cmd', 'sleep 600 & wait');
    expect(res).toMatchObject({ code: 1, out: expect.stringContaining('timed out') });
  }));

  it('rejects bad arguments and works outside Git', sandboxed(async ({ app, verify }) => {
    expect((await verify('run', '--cmd')).code).toBe(2);
    expect((await verify('launch')).code).toBe(2);
    rmSync(join(app, '.git'), { recursive: true });
    expect((await verify('run', '--cmd', 'exit 0')).code).toBe(0);
    expect(await verify('status')).toMatchObject({ code: 1, out: expect.stringContaining('not a Git repository') });
  }));
});

describe('skill packaging', () => {
  const front = (name: string) => readFileSync(join(PKG_ROOT, 'skills', name, 'SKILL.md'), 'utf8').split('\n---\n')[0]!;

  it('keeps the root free of SKILL.md, which would hide every other skill', () => {
    expect(existsSync(join(PKG_ROOT, 'SKILL.md'))).toBe(false);
  });

  it('shows only skills that work without the nim-skill CLI', () => {
    for (const name of readdirSync(join(PKG_ROOT, 'skills'))) {
      expect(/\n {2}internal: true/.test(front(name)), name).toBe(name !== 'nim-skill');
    }
  });

  it('uses only Agent Skills spec fields and one version', () => {
    const allowed = ['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools'];
    const text = front('nim-skill');
    for (const [, key] of text.matchAll(/^([a-z_-]+):/gm)) expect(allowed).toContain(key);
    const plugin = JSON.parse(readFileSync(join(SKILL, '.claude-plugin', 'plugin.json'), 'utf8')) as { version: string };
    expect(text).toContain(`version: "${plugin.version}"`);
  });
});
