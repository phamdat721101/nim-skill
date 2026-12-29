/**
 * src/jobs/gate.ts — deterministic commit gate + receipt (PRD 31 Guardrails; A1/A16–A20).
 * Model proposes, harness commits: scope → secrets → refusal → verify (cwd =
 * worktree, async) must all pass before a hook-free `git commit` whose trailer
 * carries the receipt's preCommitHash (which binds tree and parent).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatFinding, hiddenFiles, inspectChange } from '../../skills/nim-skill/scripts/integrity.mjs';
import { hash } from '../knowledge/schema.js';
import { checkContent, checkPathScope } from '../guard/scope.js';
import { credentialValues, scrubbedEnv } from '../guard/credentials.js';
import type { JobCatalog } from './catalog.js';
import { changedPaths, fileAt, git } from './git.js';
import { HarnessError, type HarnessdConfig, type JobReceipt, type JobSpec, type ReceiptCheck } from './schema.js';
import { runCapture } from './worker.js';

export interface CommitOutcome { committed: boolean; sha?: string; receipt?: JobReceipt; blocked?: ReceiptCheck[]; checks: ReceiptCheck[] }
export const TRAILER = 'Nim-Receipt';

/** Run verify commands in `cwd` with a scrubbed env (shared by gate, revalidate and merge). */
export async function runVerify(commands: string[], cwd: string, cfg: HarnessdConfig, spec?: JobSpec, env: NodeJS.ProcessEnv = process.env): Promise<ReceiptCheck[]> {
  const checks: ReceiptCheck[] = [];
  const workerEnv = scrubbedEnv(env, [...cfg.guards.envPassthrough, ...(spec?.env ?? [])]);
  for (const command of commands) {
    const r = await runCapture(command, { cwd, env: workerEnv, timeoutMs: spec?.timeoutMs ?? cfg.defaultTimeoutMs, maxChars: 1500 });
    checks.push({ name: `verify:${command}`, passed: r.ok, detail: r.ok ? undefined : r.detail || `exit ${r.exitCode}` });
  }
  return checks;
}

/** The job's own diff must not weaken the checks that judge it, unless the DAG allows it. */
function checkIntegrity(cwd: string, base: string, files: string[], allowed: boolean): ReceiptCheck {
  const hidden = hiddenFiles(git(cwd, ['ls-files', '-v', '-z']), (p) => existsSync(join(cwd, p)));
  // Verification would run files that the commit does not contain, so this is never allowed.
  if (hidden.length) return { name: 'check-integrity', passed: false, detail: `hidden from git: ${hidden.join(', ')}`.slice(0, 2000) };
  const findings = inspectChange(files, (p) => fileAt(cwd, base, p), (p) => { try { return readFileSync(join(cwd, p), 'utf8'); } catch { return null; } });
  return { name: 'check-integrity', passed: allowed || findings.length === 0, detail: findings.length ? findings.map(formatFinding).join('; ').slice(0, 2000) : undefined };
}

export const verifyCommandsFor = (spec: JobSpec, cfg: HarnessdConfig): string[] => [...new Set([...spec.verify, ...cfg.verificationCommands])];

export function preCommitHashOf(body: Omit<JobReceipt, 'preCommitHash' | 'commitSha' | 'createdAt' | 'receiptHash' | 'sequence' | 'previousReceiptHash'>): string {
  return hash(body);
}

export async function commitJob(catalog: JobCatalog, cfg: HarnessdConfig, batchId: string, jobId: string, message: string, env: NodeJS.ProcessEnv = process.env): Promise<CommitOutcome> {
  const state = catalog.readJob(batchId, jobId);
  const batch = catalog.readBatch(batchId);
  if (!state || !batch) throw new HarnessError('NOT_FOUND', `Unknown job ${jobId} in ${batchId}`);
  if (state.status === 'COMMITTED' || state.status === 'MERGED') {
    const receipt = catalog.receipts().find((r) => r.receiptHash === state.commit?.receiptHash);
    return { committed: true, sha: state.commit?.sha, receipt, checks: receipt?.checks ?? [] };
  }
  if (state.status !== 'PASSED') throw new HarnessError('BLOCKED', `Job ${jobId} is ${state.status}; only PASSED jobs can be committed`);
  if (!state.worktree) throw new HarnessError('BLOCKED', 'Commit requires isolation "git-worktree" (a local-isolation job shares the user tree)');
  const spec = batch.specs[jobId] as JobSpec, cwd = state.worktree.path;

  const checks: ReceiptCheck[] = [];
  const head = git(cwd, ['rev-parse', 'HEAD']);
  checks.push({ name: 'base', passed: head === state.worktree.baseSha, detail: head === state.worktree.baseSha ? undefined : 'job created its own commits; the gate only commits harness-reviewed changes' });
  const files = changedPaths(cwd);
  checks.push({ name: 'diff', passed: files.length > 0, detail: files.length ? undefined : 'no changes to commit' });
  if (cfg.guards.enforcePathScope) checks.push(checkPathScope(files, spec.allowedPaths));
  if (cfg.guards.blockSecrets) checks.push(checkContent(cwd, files, credentialValues(env)));
  checks.push(checkIntegrity(cwd, head, files, spec.mayChangeChecks === true));
  checks.push({ name: 'refusal', passed: !state.refusal?.detected, detail: state.refusal?.detected ? `refusal pattern ${state.refusal.pattern}` : undefined });
  const verify = verifyCommandsFor(spec, cfg);
  if (cfg.guards.requireExitZero) {
    if (verify.length === 0) checks.push({ name: 'verify', passed: false, detail: 'no verification command: set verify, harnessd.verificationCommands, or guards.requireExitZero=false' });
    else if (checks.every((c) => c.passed)) checks.push(...await runVerify(verify, cwd, cfg, spec, env));
    else checks.push({ name: 'verify', passed: false, detail: 'skipped: earlier gate check failed' });
  }
  const blocked = checks.filter((c) => !c.passed);
  if (blocked.length) {
    state.reason = `commit blocked: ${blocked.map((c) => c.name).join(', ')}`;
    catalog.saveJob(state);
    catalog.appendEvent(batchId, jobId, 'commit-blocked', { checks: blocked.map((c) => c.name) });
    return { committed: false, blocked, checks };
  }

  git(cwd, ['add', '-A', '--', ...files]);
  const treeSha = git(cwd, ['write-tree']);
  const diffHash = hash(git(cwd, ['diff', '--cached', '--binary', '--no-renames', head]));
  const body = { schemaVersion: 1 as const, jobId, batchId, specHash: state.specHash, baseSha: state.worktree.baseSha, parentSha: head, treeSha, diffHash, changedFiles: files, checks };
  const preCommitHash = preCommitHashOf(body);
  git(cwd, ['-c', 'user.name=nim-harness', '-c', 'user.email=nim-harness@localhost', 'commit', '--no-verify', '-q', '-m', message, '-m', `${TRAILER}: ${preCommitHash}`]);
  const commitSha = git(cwd, ['rev-parse', 'HEAD']);
  if (git(cwd, ['rev-parse', `${commitSha}^{tree}`]) !== treeSha) throw new HarnessError('CONFLICT', 'Committed tree differs from the gated tree');
  const receipt = catalog.appendReceipt((prev, sequence) => {
    const full = { ...body, sequence, previousReceiptHash: prev?.receiptHash ?? null, preCommitHash, commitSha, createdAt: new Date().toISOString() };
    return { ...full, receiptHash: hash(full) };
  });
  state.status = 'COMMITTED'; state.commit = { sha: commitSha, receiptHash: receipt.receiptHash }; delete state.reason;
  catalog.saveJob(state);
  catalog.appendEvent(batchId, jobId, 'committed', { sha: commitSha });
  return { committed: true, sha: commitSha, receipt, checks };
}

/** Independent receipt verification: recompute hashes, trailer, tree and parent bindings. */
export function verifyReceipt(root: string, receipt: JobReceipt): { valid: boolean; problems: string[] } {
  const problems: string[] = [];
  const { sequence: _s, previousReceiptHash: _p, preCommitHash, commitSha, createdAt: _c, receiptHash, ...body } = receipt;
  if (preCommitHashOf(body) !== preCommitHash) problems.push('preCommitHash mismatch');
  const { receiptHash: _r, ...full } = receipt;
  if (hash(full) !== receiptHash) problems.push('receiptHash mismatch');
  const msg = git(root, ['log', '-1', '--format=%B', commitSha], { allowFail: true });
  if (!msg.includes(`${TRAILER}: ${preCommitHash}`)) problems.push('commit trailer mismatch');
  if (git(root, ['rev-parse', `${commitSha}^{tree}`], { allowFail: true }) !== receipt.treeSha) problems.push('tree mismatch');
  if (git(root, ['rev-parse', `${commitSha}^`], { allowFail: true }) !== receipt.parentSha) problems.push('parent mismatch');
  return { valid: problems.length === 0, problems };
}
