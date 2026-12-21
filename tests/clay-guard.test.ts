import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadHooksJson } from '../src/config.js';
import { dispatchHook } from '../src/hooks/dispatch.js';

const RECIPE = join(process.cwd(), 'examples/clay-guard');
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function check(fixture: string, ...flags: string[]) {
  return spawnSync('node', [join(RECIPE, 'check-workflow.mjs'), join(RECIPE, 'fixtures', fixture), ...flags], { encoding: 'utf8' });
}

/** The recipe's own hooks config, with the auditor store moved to a temp dir. */
function recipeConfig() {
  const cfg = loadHooksJson(RECIPE);
  if (!cfg) throw new Error('recipe nim.json did not load');
  const store = mkdtempSync(join(tmpdir(), 'nim-clay-guard-')); dirs.push(store);
  return { ...cfg, auditor: { ...cfg.auditor, store } };
}

const bash = (command: string, extra: Record<string, unknown> = {}) => ({ session_id: 's1', tool_name: 'Bash', tool_input: { command }, ...extra });

describe('clay-guard check-workflow.mjs', () => {
  it('fails the broken fixture on the dangling pin (#21) and the $.toolResult path (#19), and warns on #18', () => {
    const result = check('broken-workflow.json');
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('ERROR #21');
    expect(result.stdout).toContain('n_qualify_old');
    expect(result.stdout).toContain('ERROR #19');
    expect(result.stdout).toContain('WARN #18');
  });

  it('passes the clean fixture, also under --strict', () => {
    expect(check('clean-workflow.json').status).toBe(0);
    expect(check('clean-workflow.json', '--strict').status).toBe(0);
  });

  it('warns on the input a real Clay delete left unwired (#21 as of CLI 1.33.0), and fails it under --strict', () => {
    const result = check('live-export-2026-12-21.json');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('WARN #21');
    expect(result.stdout).toContain('inputSchema.properties.domain');
    expect(check('live-export-2026-12-21.json', '--strict').status).toBe(1);
  });

  it('exits 2 on a missing file', () => {
    expect(check('does-not-exist.json').status).toBe(2);
  });
});

describe('clay-guard recipe config and seeds', () => {
  it('loads as a valid hooks profile with the strict auditor', () => {
    const cfg = loadHooksJson(RECIPE);
    expect(cfg?.enabled).toBe(true);
    expect(cfg?.auditor).toMatchObject({ enabled: true, threshold: 4, mode: 'strict' });
  });

  it('ships five seed lessons in the nim-lessons shape, each citing its Clay issue', () => {
    const rows = readFileSync(join(RECIPE, 'lessons.seed.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(row).toMatchObject({ source: 'manual', severity: 'warning' });
      expect(typeof row.id).toBe('string');
      expect(typeof row.capturedAt).toBe('string');
      expect(row.triggerShape).toMatchObject({ toolName: 'Bash', pathGlob: '*' });
      expect(row.whatWentWrong).toMatch(/clay-run\/agent-plugins#\d+/);
      expect(row.correctPattern).toMatch(/Re-check after/);
    }
  });
});

describe('clay-guard hooks alongside the Clay agent plugin', () => {
  it('makes no permission decision on an ordinary clay call, so the plugin\'s own auto-approve stands', () => {
    const result = dispatchHook('claude', 'pre-tool', bash('clay whoami'), recipeConfig(), RECIPE);
    expect(result.exitCode).toBe(0);
    expect(JSON.stringify(result.output ?? {})).not.toMatch(/permissionDecision|"block"/);
  });

  it('denies the 4th identical failing clay call in one task, capping billed retries at 3', () => {
    const cfg = recipeConfig();
    const run = 'clay workflows run wf_123';
    const failure = bash(run, { tool_response: 'Error: Invalid returnData shape in AI action task callback' });
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect(dispatchHook('claude', 'pre-tool', bash(run), cfg, RECIPE).exitCode).toBe(0);
      dispatchHook('claude', 'post-tool', failure, cfg, RECIPE);
    }
    const fourth = dispatchHook('claude', 'pre-tool', bash(run), cfg, RECIPE);
    expect(fourth.exitCode).toBe(1);
    expect(JSON.stringify(fourth.output)).toContain('"permissionDecision":"deny"');
    // A different action in the same task is unaffected.
    expect(dispatchHook('claude', 'pre-tool', bash('clay whoami'), cfg, RECIPE).exitCode).toBe(0);
  });
});
