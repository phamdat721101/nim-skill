import { describe, it, expect, afterEach } from 'vitest';
import { request } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { engine, gitRepo } from './harness-helpers.js';
import { startDaemon, defaultSocketPath, daemonInfoPath, type RunningDaemon } from '../src/harnessd/server.js';
import { callDaemon } from '../src/harnessd/client.js';

const open: RunningDaemon[] = [];
afterEach(async () => { for (const d of open.splice(0)) await d.close(); });

function raw(socket: string, opts: { method: string; path: string; headers: Record<string, string>; body?: string }): Promise<{ status: number; text: string }> {
  return new Promise((res, rej) => {
    const r = request({ socketPath: socket, method: opts.method, path: opts.path, headers: opts.headers }, (resp) => { let t = ''; resp.on('data', (c) => (t += c)); resp.on('end', () => res({ status: resp.statusCode!, text: t })); });
    r.on('error', rej); if (opts.body) r.write(opts.body); r.end();
  });
}

describe('harnessd (local daemon)', () => {
  it('uses a short socket path that fits macOS sun_path limits', () => {
    expect(Buffer.byteLength(defaultSocketPath('/a/very/long/' + 'x'.repeat(300)))).toBeLessThanOrEqual(104);
  });

  it('rejects unauthenticated, non-local-Host and non-JSON requests (A15)', async () => {
    const root = gitRepo();
    const e = engine(root);
    const d = await startDaemon(e); open.push(d);
    const sock = d.info.socket!;
    expect((await raw(sock, { method: 'GET', path: '/v1/jobs/x/status', headers: { host: 'localhost' } })).status).toBe(401);
    expect((await raw(sock, { method: 'GET', path: '/v1/jobs/x/status', headers: { host: 'evil.example', authorization: `Bearer ${d.token}` } })).status).toBe(403);
    expect((await raw(sock, { method: 'POST', path: '/v1/jobs/run', headers: { host: 'localhost', authorization: `Bearer ${d.token}`, 'content-type': 'text/plain' }, body: '{}' })).status).toBe(415);
    expect((await raw(sock, { method: 'GET', path: '/v1/jobs/nope/status', headers: { host: 'localhost', authorization: `Bearer ${d.token}` } })).status).toBe(404);
  });

  it('submits in <50ms, runs jobs in the background, and streams events over SSE', async () => {
    const root = gitRepo();
    const e = engine(root);
    const d = await startDaemon(e); open.push(d);
    const t0 = performance.now();
    const handle = (await callDaemon(e.catalog.dir, 'POST', '/v1/jobs/batch', { version: 1, jobs: [{ id: 'a', shell: 'sleep 0.3; echo a' }, { id: 'b', shell: 'echo b', dependsOn: ['a'] }] }))!;
    const elapsed = performance.now() - t0;
    expect(handle.status).toBe(200);
    expect(elapsed).toBeLessThan(2000); // transport sanity bound only; the <50ms submit oracle is the engine test below
    const batchId = (handle.body as { batch_id: string }).batch_id;
    const events: string[] = await new Promise((res) => {
      const seen: string[] = [];
      const r = request({ socketPath: d.info.socket, path: `/v1/events/stream?batch=${batchId}`, headers: { host: 'localhost', authorization: `Bearer ${d.token}` } }, (resp) => {
        resp.on('data', (c: Buffer) => { for (const m of c.toString().matchAll(/^event: (\S+)/gm)) seen.push(m[1]!); if (seen.includes('batch')) { r.destroy(); res(seen); } });
      });
      r.end();
    });
    expect(events).toEqual(expect.arrayContaining(['queued', 'started', 'finished', 'batch']));
    const status = await callDaemon(e.catalog.dir, 'GET', `/v1/jobs/${batchId}/status?wait=5000`);
    expect(status!.body).toMatchObject({ a: 'PASSED', b: 'PASSED', status: 'DONE' });
  });

  it('engine submit returns the async handle in <50ms (A22)', async () => {
    const root = gitRepo();
    const e = engine(root);
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      await e.submit({ version: 1, jobs: [{ id: `x${i}`, shell: 'true' }] }, 'background');
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    expect(times[2]).toBeLessThan(50); // median
  });

  it('EDGE-01 network_drop: a registered but dead daemon falls back to in-process (no error)', async () => {
    const root = gitRepo();
    const e = engine(root);
    const d = await startDaemon(e);
    const info = { ...d.info };
    await d.close();
    writeFileSync(daemonInfoPath(e.catalog.dir), JSON.stringify(info)); // stale registration after a crash
    expect(await callDaemon(e.catalog.dir, 'GET', '/v1/jobs/x/status')).toBeNull();
    // A restarted daemon reclaims the stale socket path.
    const again = await startDaemon(e, { socket: info.socket }); open.push(again);
    expect((await callDaemon(e.catalog.dir, 'GET', '/v1/jobs/none/status'))!.status).toBe(404);
    expect(join(info.socket!)).toBe(again.info.socket);
  });
});
