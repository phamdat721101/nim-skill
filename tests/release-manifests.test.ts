import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PKG_ROOT } from '../src/install.js';

const read = (f: string) => readFileSync(join(PKG_ROOT, f), 'utf8');
describe('release manifests match the package', () => {
  const version = (JSON.parse(read('package.json')) as { version: string }).version;
  const skills = readdirSync(join(PKG_ROOT, 'skills')).filter((d) => existsSync(join(PKG_ROOT, 'skills', d, 'SKILL.md')) && !['nim-skill', 'nim-toolkit'].includes(d)).sort();
  it('same version', () => {
    expect(/^version: (.+)$/m.exec(read('.anthropic-skills.yaml'))![1]).toBe(version);
    expect(/^version = "(.+)"$/m.exec(read('clawhub.toml'))![1]).toBe(version);
  });
  it('same skill list', () => {
    expect([...read('.anthropic-skills.yaml').matchAll(/^ {2}- (nim-[a-z-]+)$/gm)].map((m) => m[1]).sort()).toEqual(skills);
    expect([.../members = \[(.*)\]/.exec(read('clawhub.toml'))![1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort()).toEqual(skills);
  });
});
