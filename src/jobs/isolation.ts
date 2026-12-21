/**
 * src/jobs/isolation.ts — where a job runs (PRD 31 §Execution).
 *   local         the repository root itself (scheduler forces concurrency 1, A8)
 *   git-worktree  one worktree + branch nim/<batch>/<job> per job (A12)
 *   remote        typed stub: contract documented, no SDK dependency (v1 out of scope)
 */
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { git, gitOk } from './git.js';
import { HarnessError } from './schema.js';

export interface IsolationContext { root: string; batchId: string; jobId: string; baseSha: string; worktreeRoot: string }
export interface PreparedIsolation { cwd: string; worktree?: { path: string; branch: string; baseSha: string } }
export interface IsolationAdapter { readonly name: 'local' | 'git-worktree' | 'remote'; prepare(ctx: IsolationContext): PreparedIsolation; release(ctx: IsolationContext, prepared: PreparedIsolation): void }

export const branchFor = (batchId: string, jobId: string): string => `nim/${batchId}/${jobId}`;
export const worktreePathFor = (ctx: Pick<IsolationContext, 'root' | 'worktreeRoot' | 'batchId'>, jobId: string): string => resolve(ctx.root, ctx.worktreeRoot, ctx.batchId, jobId);

export const localIsolation: IsolationAdapter = {
  name: 'local',
  prepare: (ctx) => ({ cwd: ctx.root }),
  release: () => undefined,
};

/** Remove a stale worktree/branch left by an interrupted attempt so re-adds are idempotent. */
export function removeWorktree(root: string, path: string, branch?: string): void {
  if (existsSync(path)) git(root, ['worktree', 'remove', '--force', path], { allowFail: true });
  git(root, ['worktree', 'prune'], { allowFail: true });
  if (branch && gitOk(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])) git(root, ['branch', '-D', branch], { allowFail: true });
}

export const worktreeIsolation: IsolationAdapter = {
  name: 'git-worktree',
  prepare(ctx) {
    const path = worktreePathFor(ctx, ctx.jobId), branch = branchFor(ctx.batchId, ctx.jobId);
    removeWorktree(ctx.root, path, branch);
    mkdirSync(dirname(path), { recursive: true });
    git(ctx.root, ['worktree', 'add', '-b', branch, path, ctx.baseSha]);
    return { cwd: path, worktree: { path, branch, baseSha: ctx.baseSha } };
  },
  release: () => undefined, // kept for gate/commit/merge; pruned by `harness merge --prune`
};

export const remoteIsolation: IsolationAdapter = {
  name: 'remote',
  prepare() {
    throw new HarnessError('ISOLATION_UNAVAILABLE', 'remote isolation is a v1 contract stub: an adapter must upload a tarball excluding .git, keep credentials host-side, enforce harnessd.guards.egressAllowlist, and return the worker cwd. Use isolation "git-worktree" or "local".');
  },
  release: () => undefined,
};

export function isolationFor(name: IsolationAdapter['name']): IsolationAdapter {
  return name === 'git-worktree' ? worktreeIsolation : name === 'remote' ? remoteIsolation : localIsolation;
}
