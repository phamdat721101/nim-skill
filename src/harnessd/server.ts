/**
 * src/harnessd/server.ts — local-only harnessd (PRD 31 §7; A11/A15).
 * Same engine as the CLI, exposed on a Unix socket (default) or 127.0.0.1:<port>.
 * Every request needs the 0600 bearer token; Host must be local; POST bodies must
 * be application/json (≤1 MiB). /v1/events/stream is SSE over events.jsonl.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { sha256 } from '../security/content-hash.js';
import type { HarnessEngine } from '../jobs/engine.js';
import { HarnessError } from '../jobs/schema.js';

export interface DaemonInfo { pid: number; socket?: string; port?: number; startedAt: string }
const MAX_BODY = 1024 * 1024;
const STATUS: Record<string, number> = { INVALID_INPUT: 400, NOT_FOUND: 404, LOCKED: 409, CONFLICT: 409, BLOCKED: 409, DISABLED: 412, ISOLATION_UNAVAILABLE: 501, TRANSPORT: 502 };

/** Short, per-repo socket path: macOS caps sun_path at 104 bytes (A11). */
export function defaultSocketPath(root: string): string {
  const name = `nimh-${sha256(root).slice(0, 12)}.sock`;
  const preferred = join(tmpdir(), name);
  return Buffer.byteLength(preferred) <= 100 ? preferred : join('/tmp', name);
}

export const daemonInfoPath = (stateDir: string) => join(stateDir, 'daemon.json');
export const daemonTokenPath = (stateDir: string) => join(stateDir, 'daemon.token');

export function ensureToken(stateDir: string): string {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = daemonTokenPath(stateDir);
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 });
  chmodSync(file, 0o600);
  return readFileSync(file, 'utf8').trim();
}

function socketAlive(path: string): Promise<boolean> {
  return new Promise((res) => { const s = connect(path); s.once('connect', () => { s.destroy(); res(true); }); s.once('error', () => res(false)); });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > MAX_BODY) throw new HarnessError('INVALID_INPUT', 'Request body exceeds 1 MiB'); chunks.push(c as Buffer); }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new HarnessError('INVALID_INPUT', 'Request body is not valid JSON'); }
}

export interface RunningDaemon { info: DaemonInfo; token: string; close(): Promise<void> }

export async function startDaemon(engine: HarnessEngine, opts: { socket?: string; port?: number } = {}): Promise<RunningDaemon> {
  const stateDir = engine.catalog.dir;
  const token = ensureToken(stateDir);
  const tokenBuf = Buffer.from(`Bearer ${token}`);
  const useTcp = opts.port !== undefined && !opts.socket;
  const socket = useTcp ? undefined : opts.socket ?? defaultSocketPath(engine.root);
  if (socket && existsSync(socket)) {
    if (await socketAlive(socket)) throw new HarnessError('CONFLICT', `harnessd already listening on ${socket}`);
    rmSync(socket, { force: true }); // stale socket from a crashed daemon (EDGE-01)
  }
  const allowedHosts = new Set(['localhost', '127.0.0.1', ...(useTcp ? [`localhost:${opts.port}`, `127.0.0.1:${opts.port}`] : [])]);

  const server = createServer(async (req, res) => {
    try {
      const auth = Buffer.from(req.headers.authorization ?? '');
      if (auth.length !== tokenBuf.length || !timingSafeEqual(auth, tokenBuf)) return send(res, 401, { error: { code: 'UNAUTHORIZED', message: 'missing or invalid bearer token' } });
      if (!allowedHosts.has(String(req.headers.host ?? ''))) return send(res, 403, { error: { code: 'FORBIDDEN', message: 'non-local Host header' } });
      if (req.method === 'POST' && !String(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, { error: { code: 'UNSUPPORTED_MEDIA', message: 'POST requires application/json' } });
      const url = new URL(req.url ?? '/', 'http://localhost');
      const parts = url.pathname.split('/').filter(Boolean); // ['v1', ...]
      if (parts[0] !== 'v1') return send(res, 404, { error: { code: 'NOT_FOUND', message: 'unknown route' } });
      const r = parts.slice(1).join('/');
      if (req.method === 'GET' && r === 'events/stream') return stream(engine, url, req, res);
      const body = req.method === 'POST' ? await readBody(req) as Record<string, unknown> : {};
      let out: unknown;
      if (req.method === 'POST' && r === 'init') out = engine.init({ dryRun: Boolean(body.dryRun) });
      else if (req.method === 'POST' && r === 'context/assemble') out = await engine.ctx(String(body.intent ?? ''), (body.files as string[]) ?? [], { session: body.session as string | undefined, budget: body.budget as number | undefined });
      else if (req.method === 'POST' && r === 'jobs/batch') out = await engine.submit(body, 'background');
      else if (req.method === 'POST' && r === 'jobs/run') out = await engine.submitJob(body, 'background');
      else if (req.method === 'GET' && parts[1] === 'jobs' && parts[3] === 'status') out = await engine.waitFor(parts[2]!, Math.min(Number(url.searchParams.get('wait') ?? 0), 120_000));
      else if (req.method === 'GET' && parts[1] === 'jobs' && parts[3] === 'tail') out = engine.tail(parts[2]!, Number(url.searchParams.get('lines') ?? 15));
      else if (req.method === 'POST' && parts[1] === 'jobs' && parts[3] === 'revalidate') out = await engine.revalidate(parts[2]!);
      else if (req.method === 'POST' && parts[1] === 'jobs' && parts[3] === 'commit') out = await engine.commit(parts[2]!, String(body.message ?? `nim-harness: ${parts[2]}`));
      else if (req.method === 'POST' && parts[1] === 'jobs' && parts[2] === 'batch' && parts[4] === 'merge') out = await engine.merge(parts[3]!, Boolean(body.prune));
      else if (req.method === 'POST' && parts[1] === 'jobs' && parts[2] === 'batch' && parts[4] === 'export') out = engine.exportReport(parts[3]!, String(body.out ?? 'findings'));
      else if (req.method === 'GET' && parts[1] === 'jobs' && parts[2] === 'batch' && parts[4] === 'events') out = engine.events(parts[3]!, Number(url.searchParams.get('after') ?? 0));
      else if (req.method === 'POST' && r === 'memory/consolidate') out = body.async ? await engine.consolidateAsync(String(body.session ?? ''), 'background') : await engine.consolidate(String(body.session ?? ''));
      else if (req.method === 'POST' && r === 'memory/ingest') out = await engine.ingest(String(body.path ?? ''));
      else return send(res, 404, { error: { code: 'NOT_FOUND', message: `unknown route ${req.method} ${url.pathname}` } });
      send(res, 200, out);
    } catch (e) {
      const err = e as HarnessError;
      send(res, STATUS[err.code] ?? 500, { error: { code: err.code ?? 'INTERNAL', message: err.message } });
    }
  });

  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    if (socket) server.listen(socket, () => resolveListen());
    else server.listen(opts.port, '127.0.0.1', () => resolveListen());
  });
  if (socket) chmodSync(socket, 0o600);
  const info: DaemonInfo = { pid: process.pid, ...(socket ? { socket } : { port: opts.port }), startedAt: new Date().toISOString() };
  writeFileSync(daemonInfoPath(stateDir), JSON.stringify(info), { mode: 0o600 });
  return {
    info, token,
    close: () => new Promise<void>((done) => {
      server.closeAllConnections?.();
      server.close(() => { if (socket) rmSync(socket, { force: true }); rmSync(daemonInfoPath(stateDir), { force: true }); done(); });
    }),
  };
}

/** SSE: replay events after `after`, then poll the append-only log (0 LLM tokens). */
function stream(engine: HarnessEngine, url: URL, req: IncomingMessage, res: ServerResponse): void {
  const batch = url.searchParams.get('batch');
  if (!batch) return send(res, 400, { error: { code: 'INVALID_INPUT', message: 'batch query parameter required' } });
  let after = Number(url.searchParams.get('after') ?? 0);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const flush = () => { for (const ev of engine.events(batch, after)) { res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`); after = ev.seq; } };
  flush();
  const poll = setInterval(flush, 250), beat = setInterval(() => res.write(': ping\n\n'), 15_000);
  req.on('close', () => { clearInterval(poll); clearInterval(beat); });
}
