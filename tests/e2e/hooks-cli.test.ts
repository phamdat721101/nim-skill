import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { execSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cliPath = `${process.cwd()}/dist/cli.js`;
const dirs: string[] = [];

beforeAll(() => {
  execSync('npm run build', { cwd: process.cwd(), stdio: 'pipe' });
}, 60_000);
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function dispatch(cwd: string, event: string, payload: object) {
  return spawnSync('node', [cliPath, 'hooks', 'dispatch', '--host', 'claude', '--event', event, '--stdin'], {
    cwd, input: JSON.stringify(payload), encoding: 'utf8',
  });
}

describe('nim-skill hooks dispatch', () => {
  it('is a silent no-op in a repo without nim.json', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'nim-hooks-noconfig-')); dirs.push(cwd);
    for (const event of ['start', 'prompt', 'pre-tool', 'post-tool', 'end']) {
      const result = dispatch(cwd, event, { prompt: 'fix the auth bug', session_id: 't1', tool_name: 'Write' });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
    }
    expect(existsSync(join(cwd, '.nim'))).toBe(false);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it('still dispatches once a nim.json opts the repo in', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'nim-hooks-config-')); dirs.push(cwd);
    writeFileSync(join(cwd, 'nim.json'), '{}');
    const result = dispatch(cwd, 'start', { prompt: 'fix the auth bug', session_id: 't1' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('systemMessage');
  });
});
