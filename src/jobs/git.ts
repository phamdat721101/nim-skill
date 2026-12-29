/** Thin, argv-only git wrapper for nim-harness (never a shell string). */
import { execFileSync } from 'node:child_process';
import { HarnessError } from './schema.js';

/** Hooks are never run by harness-initiated git commands (A17). */
const SAFE = ['-c', 'core.hooksPath=/dev/null'];

export function git(cwd: string, args: string[], opts: { allowFail?: boolean; input?: string } = {}): string {
  try {
    return execFileSync('git', [...SAFE, ...args], { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], input: opts.input, maxBuffer: 64 * 1024 * 1024 }).replace(/\n$/, '');
  } catch (e) {
    if (opts.allowFail) return '';
    const err = e as { stderr?: string; message: string };
    throw new HarnessError('CONFLICT', `git ${args[0]} failed: ${(err.stderr || err.message).toString().trim().slice(0, 400)}`);
  }
}

export function gitOk(cwd: string, args: string[]): boolean {
  try { execFileSync('git', [...SAFE, ...args], { cwd, stdio: 'ignore' }); return true; } catch { return false; }
}

export const isGitRepo = (cwd: string): boolean => gitOk(cwd, ['rev-parse', '--is-inside-work-tree']);

/** Changed paths incl. untracked files; renames reported as delete+add (A16). */
export function changedPaths(cwd: string): string[] {
  const out = git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  return out.split('\0').filter(Boolean).map((entry) => entry.slice(3)).sort();
}

/** Raw file text at a commit, or null when the path does not exist there. */
export function fileAt(cwd: string, ref: string, path: string): string | null {
  try { return execFileSync('git', [...SAFE, 'show', `${ref}:${path}`], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }); } catch { return null; }
}
