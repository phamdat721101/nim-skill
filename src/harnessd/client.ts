/**
 * src/harnessd/client.ts — CLI → harnessd transport with in-process fallback (EDGE-01).
 * When no daemon is registered or it is unreachable, callers run the same engine
 * locally; a daemon that answers with an error is NOT retried locally.
 */
import { request } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { daemonInfoPath, daemonTokenPath, type DaemonInfo } from './server.js';

export interface DaemonReply { status: number; body: unknown }

export function readDaemonInfo(stateDir: string): { info: DaemonInfo; token: string } | null {
  const infoFile = daemonInfoPath(stateDir), tokenFile = daemonTokenPath(stateDir);
  if (!existsSync(infoFile) || !existsSync(tokenFile)) return null;
  try { return { info: JSON.parse(readFileSync(infoFile, 'utf8')) as DaemonInfo, token: readFileSync(tokenFile, 'utf8').trim() }; } catch { return null; }
}

/** Returns null when the daemon is absent/unreachable (caller falls back in-process). */
export function callDaemon(stateDir: string, method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 130_000): Promise<DaemonReply | null> {
  const d = readDaemonInfo(stateDir);
  if (!d) return Promise.resolve(null);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolveReply) => {
    const req = request({
      ...(d.info.socket ? { socketPath: d.info.socket } : { host: '127.0.0.1', port: d.info.port }),
      path, method, timeout: timeoutMs,
      headers: { host: d.info.socket ? 'localhost' : `127.0.0.1:${d.info.port}`, authorization: `Bearer ${d.token}`, ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown = text;
        try { parsed = JSON.parse(text); } catch { /* keep text */ }
        resolveReply({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on('error', (e: NodeJS.ErrnoException) => resolveReply(['ECONNREFUSED', 'ENOENT', 'ECONNRESET', 'EPIPE'].includes(e.code ?? '') ? null : { status: 502, body: { error: { code: 'TRANSPORT', message: e.message } } }));
    req.on('timeout', () => { req.destroy(); resolveReply({ status: 504, body: { error: { code: 'TRANSPORT', message: 'harnessd request timed out' } } }); });
    if (payload) req.write(payload);
    req.end();
  });
}
