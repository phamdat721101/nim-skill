import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveHarnessdConfig, type HarnessdConfig } from '../src/jobs/schema.js';
import { HarnessEngine } from '../src/jobs/engine.js';

/** A fresh git repo with one commit on `main`. */
export function gitRepo(files: Record<string, string> = { 'README.md': 'hello\n' }): string {
  const root = mkdtempSync(join(tmpdir(), 'nimh-git-'));
  const g = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@example.invalid'); g('config', 'user.name', 't');
  writeFileSync(join(root, '.gitignore'), '.nim/\n.nim-memory/\n');
  for (const [f, c] of Object.entries(files)) writeFileSync(join(root, f), c);
  g('add', '.'); g('commit', '-qm', 'init');
  return root;
}

export function engine(root: string, harnessd: Record<string, unknown> = {}, extra: { knowledge?: unknown; env?: NodeJS.ProcessEnv } = {}): HarnessEngine {
  const nim: Record<string, unknown> = { harnessd };
  if (extra.knowledge) nim.harness = { knowledge: extra.knowledge };
  writeFileSync(join(root, 'nim.json'), JSON.stringify(nim));
  return new HarnessEngine(root, resolveHarnessdConfig(harnessd) as HarnessdConfig, extra.env ?? { PATH: process.env.PATH, HOME: process.env.HOME });
}

export const gitOut = (root: string, ...a: string[]) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
