import { describe, it, expect, afterEach } from 'vitest';
import { rmSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  PRIMITIVES,
  UMBRELLA,
  PKG_ROOT,
  resolveHostDir,
  resolveTargetDirs,
  detectHostDirs,
  expandTargets,
  sourceOf,
  installSkill,
  HOST_DIRS,
  lifecycleRegistration,
} from '../../src/install.js';

const TMP = '.nim-install-test';
afterEach(() => rmSync(TMP, { recursive: true, force: true }));

describe('expandTargets', () => {
  it('expands `all` to every primitive + the umbrella', () => {
    const { names, unknown } = expandTargets(['all']);
    expect(unknown).toHaveLength(0);
    expect(names).toEqual([...PRIMITIVES, UMBRELLA]);
  });
  it('defaults empty targets to `all`', () => {
    expect(expandTargets([]).names).toEqual([...PRIMITIVES, UMBRELLA]);
  });
  it('dedupes and flags unknown targets', () => {
    const { names, unknown } = expandTargets(['nim-guard', 'nim-guard', 'bogus']);
    expect(names).toEqual(['nim-guard', 'bogus']);
    expect(unknown).toEqual(['bogus']);
  });
});

describe('detectHostDirs', () => {
  it('returns skills dirs for hosts whose base dir exists', () => {
    const onlyKiro = (p: string) => p.includes('.kiro');
    expect(detectHostDirs(onlyKiro)).toEqual([HOST_DIRS.kiro]);
  });
  it('falls back to claude when no host is detected', () => {
    expect(detectHostDirs(() => false)).toEqual([HOST_DIRS.claude]);
  });
});

describe('resolveTargetDirs', () => {
  it('explicit --dir wins', () => {
    expect(resolveTargetDirs(undefined, '/custom')).toEqual(['/custom']);
  });
  it('explicit --host maps to its dir', () => {
    expect(resolveTargetDirs('kiro')).toEqual([HOST_DIRS.kiro]);
    expect(resolveTargetDirs('codex')).toEqual([HOST_DIRS.codex]);
  });
  it('returns null for an unknown host', () => {
    expect(resolveTargetDirs('nope')).toBeNull();
  });
  it('auto-detects when neither host nor dir given', () => {
    expect(resolveTargetDirs(undefined, undefined, () => false)).toEqual([HOST_DIRS.claude]);
  });
});

describe('resolveHostDir', () => {
  it('maps known hosts and defaults to claude', () => {
    expect(resolveHostDir('kiro')).toBe(HOST_DIRS.kiro);
    expect(resolveHostDir(undefined)).toBe(HOST_DIRS.claude);
  });
  it('an explicit dir overrides the host', () => {
    expect(resolveHostDir('kiro', '/custom')).toBe('/custom');
  });
  it('returns null for an unknown host', () => {
    expect(resolveHostDir('nope')).toBeNull();
  });
});

describe('installSkill', () => {
  it('copies a primitive folder with its SKILL.md', () => {
    const dest = installSkill('nim-enforcer', TMP);
    expect(dest).toBe(join(TMP, 'nim-enforcer'));
    expect(existsSync(join(dest, 'SKILL.md'))).toBe(true);
    expect(readFileSync(join(dest, 'SKILL.md'), 'utf8')).toMatch(/name: nim-enforcer/);
  });

  it('installs the umbrella as nim-skill/SKILL.md', () => {
    const dest = installSkill(UMBRELLA, TMP);
    expect(existsSync(join(dest, 'SKILL.md'))).toBe(true);
    expect(readFileSync(join(dest, 'SKILL.md'), 'utf8')).toMatch(/name: nim-skill/);
  });

  it('every primitive source exists and installs', () => {
    for (const p of PRIMITIVES) {
      expect(existsSync(sourceOf(p))).toBe(true);
      const dest = installSkill(p, TMP);
      expect(readFileSync(join(dest, 'SKILL.md'), 'utf8')).toMatch(new RegExp(`name: ${p}`));
    }
  });

  it('PRIMITIVES stays in sync with every skill folder on disk (catches a missing-array-entry drift class)', () => {
    const skillsRoot = join(PKG_ROOT, 'skills');
    const onDisk = readdirSync(skillsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect([...PRIMITIVES].sort()).toEqual(onDisk);
  });

  it('every SKILL.md frontmatter is valid for strict YAML loaders (skills.sh, agent hosts)', () => {
    const files = [join(PKG_ROOT, 'SKILL.md'), ...PRIMITIVES.map((p) => join(PKG_ROOT, 'skills', p, 'SKILL.md'))];
    for (const file of files) {
      const front = readFileSync(file, 'utf8').split('\n---')[0]!;
      // An unquoted plain scalar containing ": " or " #" is invalid YAML; such skills are silently skipped.
      const bad = front.split('\n').filter((l) => /^[a-z_]+: (?![|>"'])/.test(l) && /: .*(: | #)/.test(l));
      expect(bad, file).toEqual([]);
    }
  });
});

describe('default lifecycle registrations', () => {
  it('declares a start, pre-tool, post-tool, and end path for every supported host', () => {
    for (const host of ['claude', 'codex', 'kiro', 'cursor'] as const) {
      const registration = lifecycleRegistration(host, 'nim-test-dispatch');
      expect(registration.path).toContain(`.${host}`);
      expect(JSON.stringify(registration.config)).toContain('--event start');
      expect(JSON.stringify(registration.config)).toContain('--event pre-tool');
      expect(JSON.stringify(registration.config)).toContain('--event post-tool');
      expect(JSON.stringify(registration.config)).toContain('--event end');
    }
  });

  it('scopes per-tool hooks to mutating tools instead of an empty match-all matcher', () => {
    const claude = lifecycleRegistration('claude').config.hooks as Record<string, Array<{ matcher: string }>>;
    expect(claude.PreToolUse[0].matcher).toBe('Write|Edit|MultiEdit|NotebookEdit|Bash');
    expect(new RegExp(`^(?:${claude.PreToolUse[0].matcher})$`).test('Read')).toBe(false);
    const codex = lifecycleRegistration('codex').config.hooks as Record<string, Array<{ matcher: string }>>;
    expect(codex.PreToolUse[0].matcher).toBe('Bash|apply_patch');
    expect(codex.PostToolUse[0].matcher).toBe('Bash|apply_patch');
  });

  it('uses its own packaged CLI path by default rather than PATH lookup', () => {
    expect(JSON.stringify(lifecycleRegistration('codex').config)).toContain('dist/cli.js hooks dispatch');
  });
});
