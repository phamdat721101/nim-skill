import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadHooksJson } from '../src/config.js';
import { dispatchHook } from '../src/hooks/dispatch.js';

const RECIPE = join(process.cwd(), 'examples/xrpl-solver-guard');
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** The recipe's own hooks config, with the auditor store moved to a temp dir. */
function recipeConfig() {
  const cfg = loadHooksJson(RECIPE);
  if (!cfg) throw new Error('recipe nim.json did not load');
  const store = mkdtempSync(join(tmpdir(), 'nim-xrpl-guard-')); dirs.push(store);
  return { ...cfg, auditor: { ...cfg.auditor, store } };
}

const bash = (command: string, extra: Record<string, unknown> = {}) => ({ session_id: 's1', tool_name: 'Bash', tool_input: { command }, ...extra });

describe('xrpl-solver-guard recipe config and seeds', () => {
  it('loads as a valid hooks profile with the strict auditor', () => {
    expect(loadHooksJson(RECIPE)?.auditor).toMatchObject({ enabled: true, threshold: 4, mode: 'strict' });
  });

  it('ships five seed lessons in the nim-lessons shape, each citing a public source and a re-check date', () => {
    const rows = readFileSync(join(RECIPE, 'lessons.seed.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows).toHaveLength(5);
    expect(new Set(rows.map((row) => row.id)).size).toBe(5);
    for (const row of rows) {
      expect(row).toMatchObject({ source: 'manual', severity: 'warning' });
      expect(row.triggerShape).toMatchObject({ toolName: 'Bash', pathGlob: '*' });
      expect(row.whatWentWrong).toMatch(/xrpl\.org\/docs|[\w.-]+\/[\w.-]+#\d+/);
      expect(row.correctPattern).toMatch(/Re-check after/);
    }
  });
});

describe('xrpl-solver-guard hooks', () => {
  it('denies the 4th identical failing submit in one task, and leaves other commands alone', () => {
    const cfg = recipeConfig();
    const run = 'node submit.mjs --offer XRP/RLUSD';
    const failure = bash(run, { tool_response: 'Error: engine_result tefPAST_SEQ' });
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect(dispatchHook('claude', 'pre-tool', bash(run), cfg, RECIPE).exitCode).toBe(0);
      dispatchHook('claude', 'post-tool', failure, cfg, RECIPE);
    }
    const fourth = dispatchHook('claude', 'pre-tool', bash(run), cfg, RECIPE);
    expect(fourth.exitCode).toBe(1);
    expect(JSON.stringify(fourth.output)).toContain('"permissionDecision":"deny"');
    expect(dispatchHook('claude', 'pre-tool', bash('node account-info.mjs'), cfg, RECIPE).exitCode).toBe(0);
  });
});
