/**
 * Exclusive owner lock shared by the knowledge store (recovery liveness check)
 * and nim-harness batch ownership. A lock is a hard link to a fully written
 * owner file, so a crash can never leave a lock without an owner record.
 */
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export interface LockOwner { pid: number; host: string; nonce: string; at: string }

/** True unless the pid is known dead on this host (ESRCH). EPERM ⇒ alive (owned by another user). */
export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

export function readLockOwner(lockPath: string): LockOwner | null {
  try { return JSON.parse(readFileSync(lockPath, 'utf8')) as LockOwner; } catch { return null; }
}

/** A lock is stale only when its owner is provably dead on this same host. */
export function isLockStale(owner: LockOwner | null): boolean {
  return owner !== null && owner.host === hostname() && !isPidAlive(owner.pid);
}

export interface HeldLock { owner: LockOwner; release(): void; tookOver: boolean }

/**
 * Acquire `lockPath`. When held by a dead owner on this host the lock is taken
 * over automatically (no manual recover step); a live or foreign owner ⇒ null.
 */
export function tryAcquireLock(lockPath: string): HeldLock | null {
  mkdirSync(dirname(lockPath), { recursive: true });
  const owner: LockOwner = { pid: process.pid, host: hostname(), nonce: randomUUID(), at: new Date().toISOString() };
  let tookOver = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const tmp = `${lockPath}.${owner.nonce}.tmp`;
    const fd = openSync(tmp, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(owner)); fsyncSync(fd); } finally { closeSync(fd); }
    try {
      linkSync(tmp, lockPath);
      return { owner, tookOver, release: () => { if (readLockOwner(lockPath)?.nonce === owner.nonce) rmSync(lockPath, { force: true }); } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (attempt === 0 && isLockStale(readLockOwner(lockPath))) { rmSync(lockPath, { force: true }); tookOver = true; continue; }
      return null;
    } finally { rmSync(tmp, { force: true }); }
  }
  return null;
}
