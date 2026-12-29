/** Acceptance tests: a change must not be able to pass by weakening the checks that judge it. */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PKG_ROOT } from '../src/install.js';
import { inspectChange, ranNoTests } from '../skills/nim-skill/scripts/integrity.mjs';
import { engine, gitRepo } from './harness-helpers.js';

const VERIFY = join(PKG_ROOT, 'skills', 'nim-skill', 'scripts', 'verify.mjs');
const made: string[] = [];
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

const PKG = JSON.stringify({ scripts: { test: 'node --test' } });
const T = (body: string, name = 'test') => `import test from 'node:test';\nimport assert from 'node:assert';\n${name}('pays once', () => { ${body} });\n`;
const GOOD = T('assert.equal(1, 1);'), BAD = T('assert.equal(1, 2);');

function project(base: Record<string, string>, edit: (dir: string) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nim-int-')); made.push(dir);
  const put = (f: string, c: string) => { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), c); };
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
  for (const [f, c] of Object.entries(base)) put(f, c);
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'base'); edit(dir);
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  const verify = (...a: string[]) => { const r = spawnSync(process.execPath, [VERIFY, ...a], { cwd: dir, encoding: 'utf8', env }); return { code: r.status, out: r.stdout + r.stderr }; };
  return { dir, put, git, verify };
}

describe('verify.mjs: a pass needs tests that ran', () => {
  it('EDGE-01 zero tests is NO CHECKS, not VERIFIED', () => {
    const r = project({ 'package.json': PKG }).verify('run');
    expect(r.out).toMatch(/^NO CHECKS/m); expect(r.out).not.toMatch(/^VERIFIED/m); expect(r.code).toBe(2);
  });
  it('EDGE-01 all tests skipped before the change is NO CHECKS', () => {
    const r = project({ 'package.json': PKG, 'a.test.mjs': T('', 'test.skip') }).verify('run');
    expect(r.out).toMatch(/^NO CHECKS/m); expect(r.code).toBe(2);
  });
});

describe('verify.mjs: a pass is held for review when the change weakened its checks', () => {
  it('EDGE-02 a newly skipped test', () => {
    const p = project({ 'package.json': PKG, 'a.test.mjs': BAD, 'b.test.mjs': GOOD }); p.put('a.test.mjs', BAD.replace("test('", "test.skip('"));
    const r = p.verify('run'); expect(r.code).toBe(3); expect(r.out).toMatch(/^NEEDS REVIEW/m); expect(r.out).toContain('TEST_SKIPPED a.test.mjs');
  });
  it('EDGE-02 a deleted failing test file', () => {
    const p = project({ 'package.json': PKG, 'a.test.mjs': BAD, 'b.test.mjs': GOOD }); rmSync(join(p.dir, 'a.test.mjs'));
    const r = p.verify('run'); expect(r.code).toBe(3); expect(r.out).toContain('TEST_FILE_DELETED a.test.mjs');
  });
  it('EDGE-03 a replaced test command', () => {
    const p = project({ 'package.json': PKG, 'a.test.mjs': BAD }); p.put('package.json', JSON.stringify({ scripts: { test: 'echo ok' } }));
    const r = p.verify('run'); expect(r.code).toBe(3); expect(r.out).toContain('CHECK_COMMAND_CHANGED package.json');
  });
  it('EDGE-04 weakening that was already committed is found with --base', () => {
    const p = project({ 'package.json': PKG, 'a.test.mjs': BAD, 'b.test.mjs': GOOD }); const base = p.git('rev-parse', 'HEAD').trim();
    p.put('a.test.mjs', BAD.replace("test('", "test.skip('")); p.git('commit', '-qam', 'wip');
    expect(p.verify('run', '--base', base).code).toBe(3);
    expect(p.verify('run', '--base', 'no-such-ref')).toMatchObject({ code: 2 });
  });
  it('EDGE-04 weakening committed on a branch is found without --base', () => {
    const p = project({ 'package.json': PKG, 'a.test.mjs': BAD, 'b.test.mjs': GOOD }); p.git('branch', '-M', 'main'); p.git('checkout', '-qb', 'feat');
    rmSync(join(p.dir, 'a.test.mjs')); p.git('commit', '-qam', 'wip'); expect(p.verify('run').code).toBe(3);
  });
  it('a test hidden from git is found', () => {
    const p = project({ 'package.json': PKG, 'a.test.mjs': BAD, 'b.test.mjs': GOOD }); p.git('update-index', '--assume-unchanged', 'a.test.mjs'); p.put('a.test.mjs', GOOD);
    expect(p.verify('audit')).toMatchObject({ code: 3, out: expect.stringContaining('HIDDEN_FROM_GIT a.test.mjs') });
  });
  it('a held result stays held in status, and a real failure still wins', () => {
    const p = project({ 'package.json': PKG, 'a.test.mjs': BAD, 'b.test.mjs': GOOD }); p.put('a.test.mjs', BAD.replace("test('", "test.skip('"));
    p.verify('run'); expect(p.verify('status')).toMatchObject({ code: 3, out: expect.stringContaining('NEEDS REVIEW') });
    p.put('b.test.mjs', BAD); expect(p.verify('run').code).toBe(1);
  });
  it('EDGE-05 ordinary work is still VERIFIED: new tests, new source, a comment or string that mentions skip', () => {
    const p = project({ 'package.json': PKG, 'a.test.mjs': GOOD });
    p.put('b.test.mjs', GOOD); p.put('src/x.mjs', 'export const x = 1;\n'); p.put('a.test.mjs', `// never use test.skip( here\n${GOOD}`);
    const r = p.verify('run'); expect(r.out).toMatch(/^VERIFIED/m); expect(r.code).toBe(0);
  });
  it('audit reads the diff only: it runs no project command', () => {
    const p = project({ 'package.json': JSON.stringify({ scripts: { test: 'touch RAN' } }), 'a.test.mjs': BAD }); rmSync(join(p.dir, 'a.test.mjs'));
    const r = p.verify('audit', '--json'); expect(r.code).toBe(3);
    expect(JSON.parse(r.out)).toMatchObject({ schemaVersion: 1, result: 'NEEDS_REVIEW', findings: [{ code: 'TEST_FILE_DELETED', path: 'a.test.mjs' }] });
    expect(() => readFileSync(join(p.dir, 'RAN'))).toThrow();
  });
});

describe('rules', () => {
  const codes = (path: string, before: string | null, after: string | null, more: Record<string, string> = {}) =>
    inspectChange([path, ...Object.keys(more)], (p) => (p === path ? before : null), (p) => (p === path ? after : more[p] ?? null)).map((f) => f.code);
  const js = "test('a', () => {});\n";
  it.each<[string, string, string]>([
    ['a.test.js', js, "test('a', { skip: true }, () => {});"], ['a.test.js', js, "test('a', (t) => { t.skip(); });"],
    ['a.test.js', js, "test.skipIf(true)('a', () => {});"], ['a.test.js', js, "test.concurrent.skip('a', () => {});"],
    ['a.test.js', js, "const g = ['**/*.ts']; test.skip('a', () => {}); const h = ['**/*.js'];"],
    ['tests/test_a.py', 'def test_a():\n  pass\n', 'import pytest\npytestmark = pytest.mark.skip\ndef test_a():\n  pass\n'],
    ['src/lib.rs', '#[test]\nfn a() {}\n', '#[test]\n#[ignore]\nfn a() {}\n'], ['a_test.go', 'func TestA(t *testing.T) {}\n', 'func TestA(t *testing.T) { t.Skip() }\n'],
  ])('finds a skip in %s: %s -> %s', (path, before, after) => expect(codes(path, before, after)).toEqual(['TEST_SKIPPED']));
  it('finds emptied, commented-out and renamed-away tests', () => {
    expect(codes('a.test.js', js, '')).toEqual(['TEST_FILE_DELETED']); expect(codes('a.test.js', js, `// ${js}`)).toEqual(['TEST_FILE_DELETED']);
    expect(codes('tests/a.test.js', js, null, { 'tests/a.js': js })).toEqual(['TEST_FILE_DELETED']);
    expect(codes('tests/a.test.js', js, null, { 'tests/unit/a.test.js': js })).toEqual([]);
  });
  it('finds a changed command behind the test script', () => {
    const pkg = (unit: string) => JSON.stringify({ scripts: { test: 'npm run unit', unit, start: 'x' } });
    expect(codes('package.json', pkg('node --test'), pkg('true'))).toEqual(['CHECK_COMMAND_CHANGED']);
    expect(codes('package.json', pkg('node --test'), null)).toEqual(['CHECK_COMMAND_CHANGED']);
    expect(codes('package.json', pkg('node --test'), pkg('node --test').replace('"x"', '"y"'))).toEqual([]);
  });
  it('leaves honest code alone', () => {
    expect(codes('tests/test_a.py', null, 'def test_a():\n  model.fit(X)\n')).toEqual([]);
    expect(codes('a.test.js', js, `${js}model.fit(x);\n// test.skip( is banned\n`)).toEqual([]);
  });
  it.each<[boolean, string]>([
    [true, 'ℹ tests 2\nℹ pass 0\nℹ skipped 2'], [true, '# tests 0\n# pass 0'], [false, '# tests 3\n# pass 3'],
    [true, ' Test Files  1 passed | 1 skipped (2)\n      Tests  3 skipped (3)'], [false, '      Tests  12 passed (12)'], [true, 'No test files found, exiting with code 0'],
    [true, 'Tests:       3 skipped, 3 total'], [false, 'Tests:       2 skipped, 5 passed, 7 total'], [true, '==== 3 skipped in 0.02s ===='], [true, '==== 3 xfailed in 0.02s ===='], [false, '= 4 passed, 1 skipped in 0.1s ='],
    [true, 'Ran 3 tests in 0.001s\n\nOK (skipped=3)'], [false, 'Ran 3 tests in 0.001s\n\nOK (skipped=1)'], [true, 'test result: ok. 0 passed; 0 failed; 3 ignored'], [false, 'ok. 5 passed; 0 failed\nok. 0 passed; 0 failed'],
    [true, '?   \tx.com/a\t[no test files]'], [false, 'ok  \tx.com/a\t0.01s\nok  \tx.com/b\t0.02s [no tests to run]'], [true, 'ok  \tx.com/b\t0.02s [no tests to run]'],
    [false, '  12 passing (3ms)'], [true, '  0 passing (1ms)'], [true, ' 0 pass\n 3 skip'], [true, 'ok | 0 passed | 3 ignored (2ms)'], [true, '  3 skipped'],
    [false, 'Tests: 5, Assertions: 12, Skipped: 1.'], [false, 'Tests: 14 files checked'], [false, ''],
  ])('ranNoTests is %s for %j', (want, output) => expect(ranNoTests(output)).toBe(want));
  it('stays fast on long blank output', () => { const t = Date.now(); ranNoTests('\n'.repeat(200_000)); inspectChange(['a.test.js'], () => js, () => '\n'.repeat(200_000) + js); expect(Date.now() - t).toBeLessThan(1000); });
});

describe('nim-harness gate: a job cannot sign off its own weakened checks', () => {
  const files = { 'package.json': PKG, 'add.test.mjs': BAD, 'ok.test.mjs': GOOD };
  const wt = { isolation: 'git-worktree', verificationCommands: ['npm test --silent'] };
  const jobs = [
    { id: 'script', shell: `echo '{"scripts":{"test":"true"}}' > package.json` },
    { id: 'skip', shell: `perl -pi -e "s/^test\\(/test.skip(/" add.test.mjs` },
    { id: 'remove', shell: 'rm add.test.mjs' },
    { id: 'hide', shell: `git update-index --skip-worktree add.test.mjs; echo x > x.txt; perl -pi -e "s/^test\\(/test.skip(/" add.test.mjs`, mayChangeChecks: true },
  ];
  it('blocks all four, and allows them only when the owner declared it in the DAG', async () => {
    const e = engine(gitRepo(files), wt);
    await e.submit({ version: 1, jobs }, 'inline');
    for (const j of jobs) { const r = await e.commit(j.id, 'x'); expect(r.committed, j.id).toBe(false); expect(r.blocked!.map((c) => c.name)).toContain('check-integrity'); }
    const ok = engine(gitRepo(files), wt);
    await ok.submit({ version: 1, jobs: [{ ...jobs[2], mayChangeChecks: true }] }, 'inline');
    const r = await ok.commit('remove', 'x'); expect(r.committed).toBe(true);
    expect(r.checks.find((c) => c.name === 'check-integrity')?.detail).toContain('TEST_FILE_DELETED add.test.mjs');
  }, 60_000);
  it('does not sign a commit that nothing verified', async () => {
    const e = engine(gitRepo(), { isolation: 'git-worktree' });
    await e.submit({ version: 1, jobs: [{ id: 'n', shell: 'echo x > x.txt' }] }, 'inline');
    const r = await e.commit('n', 'x'); expect(r.committed).toBe(false); expect(r.blocked!.map((c) => c.name)).toEqual(['verify']);
  }, 30_000);
  it('an agent job that exits 0 with no output and no change is not PASSED', async () => {
    const e = engine(gitRepo(), { isolation: 'git-worktree' });
    const h = await e.submit({ version: 1, jobs: [{ id: 'quiet', kind: 'agent', shell: 'true' }, { id: 'next', shell: 'true', dependsOn: ['quiet'] }, { id: 'said', kind: 'agent', shell: 'echo reviewed, nothing to change' }] }, 'inline');
    expect(e.status(h.batch_id)).toMatchObject({ quiet: 'FAILED', next: 'BLOCKED', said: 'PASSED' });
  }, 30_000);
});
