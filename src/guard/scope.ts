/**
 * src/guard/scope.ts — blast-radius checks for a job's changed files (PRD 31, A16/A18).
 * Pure functions over a worktree: path allowlist, symlink escape, binary and
 * secret-content detection (named credentials, key/value secrets, secret shapes).
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { matchesGlob } from '../lessons/match.js';
import { redactSecretText } from '../security/secrets.js';
import { SECRET_SHAPES } from './credentials.js';

export interface ScopeCheck { name: string; passed: boolean; detail?: string }

export function checkPathScope(files: string[], allowed: string[]): ScopeCheck {
  const outside = files.filter((f) => !allowed.some((g) => matchesGlob(f, g)));
  return { name: 'scope', passed: outside.length === 0, detail: outside.length ? `outside allowedPaths: ${outside.slice(0, 20).join(', ')}` : undefined };
}

const isBinary = (buf: Buffer): boolean => buf.subarray(0, 8000).includes(0);

/** Scan changed files' contents: symlink escapes, binaries, secrets and leaked credential values. */
export function checkContent(cwd: string, files: string[], leakValues: Array<{ name: string; value: string }>, allowBinary: string[] = []): ScopeCheck {
  const problems: string[] = [];
  const rootReal = realpathSync(cwd);
  for (const f of files) {
    const abs = resolve(cwd, f);
    if (!existsSync(abs) && !isSymlink(abs)) continue; // deletion
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) {
      let target: string;
      try { target = realpathSync(abs); } catch { problems.push(`${f}: dangling symlink`); continue; }
      const rel = relative(rootReal, target);
      if (rel.startsWith('..') || isAbsolute(rel)) problems.push(`${f}: symlink escapes the worktree`);
      continue;
    }
    if (!st.isFile()) continue;
    const buf = readFileSync(abs);
    if (isBinary(buf)) { if (!allowBinary.some((g) => matchesGlob(f, g))) problems.push(`${f}: binary file not allowlisted`); continue; }
    const text = buf.toString('utf8');
    if (redactSecretText(text) !== text) problems.push(`${f}: secret-shaped key/value`);
    const shape = SECRET_SHAPES.find((s) => s.re.test(text));
    if (shape) problems.push(`${f}: ${shape.id}`);
    const leak = leakValues.find((v) => text.includes(v.value));
    if (leak) problems.push(`${f}: contains the value of host credential ${leak.name}`);
  }
  return { name: 'secrets', passed: problems.length === 0, detail: problems.length ? problems.slice(0, 20).join('; ') : undefined };
}

function isSymlink(p: string): boolean { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } }
