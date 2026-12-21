/**
 * src/jobs/worker.ts — async process execution for nim-harness (PRD 31, A1/A10).
 * Every process runs in its own process group so timeouts and aborts kill the
 * whole tree; output goes to files (0600), and only a compacted, redacted tail
 * of at most `lines` lines is ever surfaced to an agent.
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, statSync } from 'node:fs';
import { compact } from '../logcompact/compact.js';
import { redactSecretText } from '../security/secrets.js';

export interface ProcessSpec { argv?: string[]; shell?: string; cwd: string; env: Record<string, string>; timeoutMs: number; signal?: AbortSignal }
export interface ProcessResult { exitCode: number | null; signal: string | null; timedOut: boolean; aborted: boolean; durationMs: number; pid?: number }

const KILL_GRACE_MS = 2000;

function killGroup(pid: number, sig: NodeJS.Signals): void {
  try { process.kill(-pid, sig); } catch { try { process.kill(pid, sig); } catch { /* already gone */ } }
}

/**
 * Kill a recorded job's process group after a scheduler crash. Group-only: the pid
 * comes from disk and may have been reused, but our jobs are always group leaders,
 * so a non-leader with that pid is never ours and must not be signalled.
 */
export function killProcessGroup(pid: number): void { try { process.kill(-pid, 'SIGKILL'); } catch { /* group gone */ } }

function launch(spec: ProcessSpec, stdio: ['ignore', number | 'pipe', number | 'pipe']) {
  const [cmd, args] = spec.shell !== undefined ? ['/bin/sh', ['-c', spec.shell]] as const : [spec.argv![0]!, spec.argv!.slice(1)] as const;
  return spawn(cmd, [...args], { cwd: spec.cwd, env: spec.env, stdio, detached: true });
}

function supervise(child: ReturnType<typeof launch>, spec: ProcessSpec, started: number, onSpawn?: (pid: number) => void): Promise<ProcessResult> {
  return new Promise((resolveResult) => {
    let timedOut = false, aborted = false, settled = false;
    const terminate = () => { if (child.pid) { killGroup(child.pid, 'SIGTERM'); setTimeout(() => child.pid && killGroup(child.pid, 'SIGKILL'), KILL_GRACE_MS).unref(); } };
    const timer = setTimeout(() => { timedOut = true; terminate(); }, spec.timeoutMs);
    timer.unref();
    const onAbort = () => { aborted = true; terminate(); };
    spec.signal?.addEventListener('abort', onAbort, { once: true });
    if (child.pid && onSpawn) onSpawn(child.pid);
    const finish = (exitCode: number | null, signal: string | null) => {
      if (settled) return; settled = true;
      clearTimeout(timer); spec.signal?.removeEventListener('abort', onAbort);
      resolveResult({ exitCode, signal, timedOut, aborted, durationMs: Date.now() - started, pid: child.pid });
    };
    child.on('error', () => finish(127, null));
    child.on('close', (code, sig) => finish(code, sig));
  });
}

/** Run a job: stdout/stderr are appended to files; resolves when the process exits. */
export function runProcess(spec: ProcessSpec, files: { stdout: string; stderr: string }, onSpawn?: (pid: number) => void): Promise<ProcessResult> {
  const out = openSync(files.stdout, 'a', 0o600), err = openSync(files.stderr, 'a', 0o600);
  try {
    return supervise(launch(spec, ['ignore', out, err]), spec, Date.now(), onSpawn);
  } finally { closeSync(out); closeSync(err); }
}

/** Run a verification command and capture a bounded, redacted detail (async; never blocks the loop). */
export async function runCapture(command: string, opts: { cwd: string; env: Record<string, string>; timeoutMs: number; maxChars?: number }): Promise<{ ok: boolean; detail: string; exitCode: number | null }> {
  const max = opts.maxChars ?? 4000;
  const child = launch({ shell: command, cwd: opts.cwd, env: opts.env, timeoutMs: opts.timeoutMs }, ['ignore', 'pipe', 'pipe']);
  let buf = '';
  const collect = (d: Buffer) => { buf = (buf + d.toString('utf8')).slice(-max * 4); };
  child.stdout?.on('data', collect); child.stderr?.on('data', collect);
  const r = await supervise(child, { shell: command, cwd: opts.cwd, env: opts.env, timeoutMs: opts.timeoutMs }, Date.now());
  const ok = r.exitCode === 0 && !r.timedOut;
  const detail = r.timedOut ? `timed out after ${opts.timeoutMs}ms` : redactSecretText(buf).trim().slice(-max);
  return { ok, detail, exitCode: r.exitCode };
}

/** Read at most the last `maxBytes` of a log file. */
function readTail(file: string, maxBytes: number): string {
  if (!existsSync(file)) return '';
  const size = statSync(file).size;
  const text = readFileSync(file, 'utf8');
  return size > maxBytes ? text.slice(-maxBytes) : text;
}

/**
 * The agent-visible tail: errors-only compaction (logcompact) of stderr+stdout,
 * falling back to the plain last N lines when no error marker exists (review
 * finding: filterErrors returns '' on a marker-less crash). Always redacted.
 */
export function buildTail(files: { stdout: string; stderr: string }, lines: number, maxChars: number): string[] {
  const raw = [readTail(files.stderr, maxChars), readTail(files.stdout, maxChars)].filter(Boolean).join('\n');
  if (!raw.trim()) return [];
  const errorsOnly = compact(raw, { strategy: 'errors-only', maxLines: 10_000, escalateOnEmpty: false });
  const chosen = errorsOnly.trim() ? errorsOnly : redactSecretText(raw);
  return chosen.split('\n').filter((l) => l.trim() !== '').slice(-lines).map((l) => l.slice(0, 500));
}
