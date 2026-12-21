/**
 * src/jobs/merge.ts — sequential merge queue (PRD 31; A6/A9, EDGE-05 rollback).
 * Committed job branches merge, in DAG order, into a dedicated integration
 * worktree (never the user's checkout). Verification re-runs after each merge;
 * a conflict or failed verify rolls that merge back and stops the queue. The
 * base branch is fast-forwarded only when the main checkout is clean and still
 * at the batch base.
 */
import type { JobCatalog } from './catalog.js';
import { git, gitOk } from './git.js';
import { branchFor, removeWorktree, worktreePathFor } from './isolation.js';
import { runVerify, verifyCommandsFor } from './gate.js';
import { HarnessError, type HarnessdConfig, type JobSpec, type ReceiptCheck } from './schema.js';

export interface MergeOutcome { merged: string[]; stoppedAt?: { jobId: string; reason: string; checks?: ReceiptCheck[] }; integrationBranch: string; fastForwarded: boolean; pruned: string[] }

export async function mergeBatch(catalog: JobCatalog, cfg: HarnessdConfig, batchId: string, opts: { prune?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<MergeOutcome> {
  const batch = catalog.readBatch(batchId);
  if (!batch?.baseSha) throw new HarnessError('NOT_FOUND', `Unknown or non-git batch ${batchId}`);
  const root = catalog.root;
  const integrationBranch = `nim/${batchId}/integration`;
  const ipath = worktreePathFor({ root, worktreeRoot: cfg.worktreeRoot, batchId }, '_integration');
  if (!gitOk(ipath, ['rev-parse', '--is-inside-work-tree'])) {
    removeWorktree(root, ipath);
    const exists = gitOk(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${integrationBranch}`]);
    git(root, exists ? ['worktree', 'add', ipath, integrationBranch] : ['worktree', 'add', '-b', integrationBranch, ipath, batch.baseSha]);
  }
  const out: MergeOutcome = { merged: [], integrationBranch, fastForwarded: false, pruned: [] };
  for (const jobId of batch.jobs) {
    const s = catalog.readJob(batchId, jobId)!;
    if (s.status !== 'COMMITTED') continue;
    const spec = batch.specs[jobId] as JobSpec;
    const before = git(ipath, ['rev-parse', 'HEAD']);
    if (!gitOk(ipath, ['-c', 'user.name=nim-harness', '-c', 'user.email=nim-harness@localhost', 'merge', '--no-ff', '--no-edit', '-q', branchFor(batchId, jobId)])) {
      git(ipath, ['merge', '--abort'], { allowFail: true });
      git(ipath, ['reset', '--hard', '-q', before]);
      out.stoppedAt = { jobId, reason: 'merge conflict' };
      catalog.appendEvent(batchId, jobId, 'merge-stopped', { reason: 'conflict' });
      break;
    }
    const checks = await runVerify(verifyCommandsFor(spec, cfg), ipath, cfg, spec, opts.env);
    if (checks.some((c) => !c.passed)) {
      git(ipath, ['reset', '--hard', '-q', before]);
      out.stoppedAt = { jobId, reason: 'post-merge verification failed', checks: checks.filter((c) => !c.passed) };
      catalog.appendEvent(batchId, jobId, 'merge-stopped', { reason: 'verify' });
      break;
    }
    s.status = 'MERGED'; catalog.saveJob(s); catalog.appendEvent(batchId, jobId, 'merged');
    out.merged.push(jobId);
  }
  // Fast-forward the user's branch only when it is clean and still at the batch base.
  const tip = git(ipath, ['rev-parse', 'HEAD']);
  const clean = git(root, ['status', '--porcelain', '--untracked-files=no']) === '';
  const head = git(root, ['rev-parse', 'HEAD']);
  if (!out.stoppedAt && out.merged.length && clean && (head === batch.baseSha || gitOk(root, ['merge-base', '--is-ancestor', head, tip]))) {
    out.fastForwarded = gitOk(root, ['merge', '--ff-only', '-q', integrationBranch]);
  }
  if (opts.prune) {
    for (const jobId of batch.jobs) {
      const s = catalog.readJob(batchId, jobId)!;
      if (s.status !== 'MERGED' || !s.worktree) continue;
      removeWorktree(root, s.worktree.path, s.worktree.branch);
      out.pruned.push(jobId);
    }
    if (out.fastForwarded) removeWorktree(root, ipath, integrationBranch);
    git(root, ['worktree', 'prune'], { allowFail: true });
  }
  return out;
}
