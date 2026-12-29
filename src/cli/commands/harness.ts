/**
 * src/cli/commands/harness.ts — the one-line `harness` verb set (PRD 31 §5/§7).
 * Registered both as `nim-skill harness <verb>` and as the standalone `harness`
 * bin. Every verb prefers a running harnessd (same engine, shared state) and
 * falls back in-process. Output is one JSON line (ctx --format xml prints XML).
 * Exit codes: 0 ok · 1 blocked/failed · 2 usage/config error.
 */
import type { Command } from 'commander';
import { resolve } from 'node:path';

type Engine = import('../../jobs/engine.js').HarnessEngine;

function out(value: unknown): void { process.stdout.write(JSON.stringify(value) + '\n'); }
function fail(e: unknown, code = 2): never {
  const err = e as { code?: string; message?: string };
  process.stdout.write(JSON.stringify({ error: { code: err.code ?? 'ERROR', message: err.message ?? String(e) } }) + '\n');
  process.exit(code);
}

/** "90s" | "10m" | "2h" | "1500" (ms) → milliseconds. */
export function parseDuration(text: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(text.trim());
  if (!m) throw Object.assign(new Error(`Invalid duration ${JSON.stringify(text)}; use 500ms, 30s, 10m or 2h`), { code: 'INVALID_INPUT' });
  return Math.round(Number(m[1]) * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] ?? 'ms'] ?? 1));
}

async function context(root: string) {
  const [{ engineFor }, { callDaemon }, { resolveHarnessdConfig }, { loadHarnessdJson }] = await Promise.all([
    import('../../jobs/engine.js'), import('../../harnessd/client.js'), import('../../jobs/schema.js'), import('../../config.js'),
  ]);
  const cfg = resolveHarnessdConfig(loadHarnessdJson(root));
  const stateDir = resolve(root, cfg?.stateDir ?? '.nim/harness');
  /** Daemon first; on absence run locally. Daemon errors propagate (never double-run). */
  const via = async <T>(method: 'GET' | 'POST', path: string, body: unknown, local: (e: Engine) => Promise<T> | T): Promise<T> => {
    const reply = cfg ? await callDaemon(stateDir, method, path, body) : null;
    if (reply) {
      if (reply.status >= 400) fail((reply.body as { error?: unknown }).error ?? reply.body, reply.status === 409 ? 1 : 2);
      return reply.body as T;
    }
    return local(await engineFor(root));
  };
  return { cfg, via, engineFor };
}

const rootOpt = (cmd: Command) => cmd.option('--root <dir>', 'workspace root', process.cwd());

export function registerHarnessVerbs(h: Command): Command {
  rootOpt(h.command('init').description('Provision .nim/harness and a nim.json harnessd block; prints the bundled SKILL.md path.'))
    .option('--dry-run', 'report what would be created; write nothing')
    .option('--template <name>', 'accepted for PRD compatibility (informational)')
    .action(async (o: { root: string; dryRun?: boolean }) => {
      try {
        const [{ HarnessEngine }, { resolveHarnessdConfig }, { loadHarnessdJson }] = await Promise.all([import('../../jobs/engine.js'), import('../../jobs/schema.js'), import('../../config.js')]);
        const root = resolve(o.root);
        const cfg = resolveHarnessdConfig(loadHarnessdJson(root)) ?? resolveHarnessdConfig({})!;
        out(new HarnessEngine(root, cfg).init({ dryRun: o.dryRun }));
      } catch (e) { fail(e); }
    });

  rootOpt(h.command('run').description('Submit a DAG (--dag) or one command (--cmd); --async returns the batch handle immediately.'))
    .option('--dag <file>', 'BatchSpec JSON file (e.g. .harness/tasks.dag.json)')
    .option('--cmd <shell>', 'single job shell command')
    .option('--id <id>', 'job id for --cmd')
    .option('--allow <globs...>', 'allowedPaths for --cmd')
    .option('--verify <cmds...>', 'verification commands for --cmd')
    .option('--async', 'return immediately with {batch_id}')
    .option('--concurrency <n>', 'max parallel jobs')
    .option('--max-cost-usd <n>', 'batch cost cap (pauses gracefully)')
    .option('--max-duration <d>', 'batch duration cap, e.g. 2h (pauses gracefully)')
    .option('--sandboxes <n>', 'remote sandbox fan-out (v1: unavailable; use git-worktree)')
    .action(async (o: { root: string; dag?: string; cmd?: string; id?: string; allow?: string[]; verify?: string[]; async?: boolean; concurrency?: string; maxCostUsd?: string; maxDuration?: string; sandboxes?: string }) => {
      try {
        if (o.sandboxes && Number(o.sandboxes) > 0) throw Object.assign(new Error('Remote sandboxes are a v1 contract stub; run with harnessd.isolation "git-worktree" instead.'), { code: 'ISOLATION_UNAVAILABLE' });
        if (Boolean(o.dag) === Boolean(o.cmd)) throw Object.assign(new Error('Pass exactly one of --dag <file> or --cmd <shell>'), { code: 'INVALID_INPUT' });
        const root = resolve(o.root);
        const { readFileSync } = await import('node:fs');
        const batch = o.dag ? JSON.parse(readFileSync(resolve(root, o.dag), 'utf8')) as Record<string, unknown>
          : { version: 1, jobs: [{ ...(o.id ? { id: o.id } : {}), shell: o.cmd, ...(o.allow ? { allowedPaths: o.allow } : {}), ...(o.verify ? { verify: o.verify } : {}) }] };
        if (o.concurrency) batch.concurrency = Number(o.concurrency);
        if (o.maxCostUsd) batch.maxCostUsd = Number(o.maxCostUsd);
        if (o.maxDuration) batch.maxDurationMs = parseDuration(o.maxDuration);
        const { via } = await context(root);
        const handle = await via('POST', '/v1/jobs/batch', batch, (e) => e.submit(batch, o.async ? 'detached' : 'inline')) as { batch_id: string };
        if (o.async) return out(handle);
        out(await via('GET', `/v1/jobs/${handle.batch_id}/status?wait=120000`, undefined, (e) => e.status(handle.batch_id)));
      } catch (e) { fail(e); }
    });

  rootOpt(h.command('status').description('Compact status digest for a batch or job (0 raw logs).'))
    .argument('[id]', 'batch or job id').option('--batch <id>').option('--job <id>').option('--wait <d>', 'poll until done or timeout, e.g. 10s')
    .action(async (id: string | undefined, o: { root: string; batch?: string; job?: string; wait?: string }) => {
      try {
        const target = id ?? o.batch ?? o.job;
        if (!target) throw Object.assign(new Error('status needs a batch or job id'), { code: 'INVALID_INPUT' });
        const wait = o.wait ? parseDuration(o.wait) : 0;
        const { via } = await context(resolve(o.root));
        out(await via('GET', `/v1/jobs/${target}/status?wait=${wait}`, undefined, (e) => e.waitFor(target, wait)));
      } catch (e) { fail(e); }
    });

  rootOpt(h.command('tail').description('Exit code + last N lines (errors-only compacted, redacted).'))
    .requiredOption('--job <id>').option('--lines <n>', 'max lines', '15').option('--errors-only', 'always on: tails are errors-only compacted')
    .action(async (o: { root: string; job: string; lines: string }) => {
      try { const { via } = await context(resolve(o.root)); out(await via('GET', `/v1/jobs/${o.job}/tail?lines=${Number(o.lines)}`, undefined, (e) => e.tail(o.job, Number(o.lines)))); } catch (e) { fail(e); }
    });

  rootOpt(h.command('revalidate').description('Independent verification pass at each committed job (fresh worktree).'))
    .option('--batch <id>').option('--job <id>').option('--async', 'accepted for PRD compatibility')
    .action(async (o: { root: string; batch?: string; job?: string }) => {
      try {
        const target = o.batch ?? o.job; if (!target) throw Object.assign(new Error('revalidate needs --batch or --job'), { code: 'INVALID_INPUT' });
        const { via } = await context(resolve(o.root)); out(await via('POST', `/v1/jobs/${target}/revalidate`, {}, (e) => e.revalidate(target)));
      } catch (e) { fail(e); }
    });

  rootOpt(h.command('commit').description('Gate (scope, secrets, refusal, verify exit 0) then commit with a receipt; exit 1 when blocked.'))
    .requiredOption('--job <id>').option('--msg <message>', 'commit message')
    .action(async (o: { root: string; job: string; msg?: string }) => {
      try {
        const message = o.msg ?? `nim-harness: ${o.job}`;
        const { via } = await context(resolve(o.root));
        const r = await via('POST', `/v1/jobs/${o.job}/commit`, { message }, (e) => e.commit(o.job, message)) as { committed: boolean };
        out(r); if (!r.committed) process.exit(1);
      } catch (e) { fail(e, (e as { code?: string }).code === 'BLOCKED' ? 1 : 2); }
    });

  rootOpt(h.command('merge').description('Sequential merge queue in an integration worktree; verify after each merge; optional prune.'))
    .requiredOption('--batch <id>').option('--prune', 'remove merged worktrees and branches')
    .action(async (o: { root: string; batch: string; prune?: boolean }) => {
      try {
        const { via } = await context(resolve(o.root));
        const r = await via('POST', `/v1/jobs/batch/${o.batch}/merge`, { prune: Boolean(o.prune) }, (e) => e.merge(o.batch, Boolean(o.prune))) as { stoppedAt?: unknown };
        out(r); if (r.stoppedAt) process.exit(1);
      } catch (e) { fail(e); }
    });

  rootOpt(h.command('export').description('Write a readable md-dir report for a batch.'))
    .requiredOption('--batch <id>').option('--out <dir>', 'output directory', 'findings').option('--format <f>', 'md-dir (only format in v1)', 'md-dir')
    .action(async (o: { root: string; batch: string; out: string }) => {
      try { const { via } = await context(resolve(o.root)); out(await via('POST', `/v1/jobs/batch/${o.batch}/export`, { out: o.out }, (e) => e.exportReport(o.batch, o.out))); } catch (e) { fail(e); }
    });

  rootOpt(h.command('ctx').description('≤400-token <context> XML over a pinned Tier-0 prefix (KV-cache safe).'))
    .argument('<intent>', 'what the next turn needs').option('--files <list>', 'comma-separated files').option('--session <id>', 'pin the prefix for this session')
    .option('--budget <n>', 'token budget', '400').option('--format <f>', 'xml | json', 'json')
    .action(async (intent: string, o: { root: string; files?: string; session?: string; budget: string; format: string }) => {
      try {
        const files = o.files ? o.files.split(',').map((f) => f.trim()).filter(Boolean) : [];
        const { via } = await context(resolve(o.root));
        const r = await via('POST', '/v1/context/assemble', { intent, files, session: o.session, budget: Number(o.budget) }, (e) => e.ctx(intent, files, { session: o.session, budget: Number(o.budget) })) as { xml: string };
        if (o.format === 'xml') process.stdout.write(r.xml + '\n'); else out(r);
      } catch (e) { fail(e); }
    });

  const mem = h.command('memory').description('Job memory: ingest sources, consolidate a session into draft skills.');
  rootOpt(mem.command('consolidate').description('Draft SKILL.md from ≥5 verified job episodes (never auto-approved).'))
    .requiredOption('--session <batchId>').option('--async', 'queue as an async in-process job')
    .action(async (o: { root: string; session: string; async?: boolean }) => {
      try { const { via } = await context(resolve(o.root)); out(await via('POST', '/v1/memory/consolidate', { session: o.session, async: Boolean(o.async) }, (e): Promise<unknown> => o.async ? e.consolidateAsync(o.session, 'detached') : e.consolidate(o.session))); } catch (e) { fail(e); }
    });
  rootOpt(mem.command('ingest').description('Ingest a workspace document as a cited source.')).argument('<path>')
    .action(async (path: string, o: { root: string }) => {
      try { const { via } = await context(resolve(o.root)); out(await via('POST', '/v1/memory/ingest', { path }, (e) => e.ingest(path))); } catch (e) { fail(e); }
    });

  rootOpt(h.command('events').description('Batch event log (append-only; the daemon also streams it via SSE).'))
    .requiredOption('--batch <id>').option('--after <seq>', 'only events after this sequence', '0')
    .action(async (o: { root: string; batch: string; after: string }) => {
      try { const { via } = await context(resolve(o.root)); out(await via('GET', `/v1/jobs/batch/${o.batch}/events?after=${Number(o.after)}`, undefined, (e) => e.events(o.batch, Number(o.after)))); } catch (e) { fail(e); }
    });

  rootOpt(h.command('serve').description('Run harnessd (local socket by default, or --port on 127.0.0.1).'))
    .option('--socket <path>').option('--port <n>')
    .action(async (o: { root: string; socket?: string; port?: string }) => {
      try {
        const { engineFor } = await context(resolve(o.root));
        const { startDaemon } = await import('../../harnessd/server.js');
        const d = await startDaemon(await engineFor(resolve(o.root)), { socket: o.socket, port: o.port ? Number(o.port) : undefined });
        out({ listening: d.info });
        const stop = () => { void d.close().then(() => process.exit(0)); };
        process.on('SIGTERM', stop); process.on('SIGINT', stop);
      } catch (e) { fail(e); }
    });

  rootOpt(h.command('worker').description('Internal: run one batch scheduler (spawned detached by run --async).'))
    .requiredOption('--batch <id>')
    .action(async (o: { root: string; batch: string }) => {
      try { const { engineFor } = await context(resolve(o.root)); const r = await (await engineFor(resolve(o.root))).runBatch(o.batch); out({ batch_id: o.batch, status: r.batch.status }); }
      catch (e) { fail(e, 1); }
    });

  rootOpt(h.command('doctor').description('Preflight: config, git state, daemon, bundled docs.'))
    .action(async (o: { root: string }) => {
      try {
        const root = resolve(o.root);
        const [{ bundledSkillDoc }, git, { readDaemonInfo }] = await Promise.all([import('../../jobs/engine.js'), import('../../jobs/git.js'), import('../../harnessd/client.js')]);
        const { cfg } = await context(root);
        const inGit = git.isGitRepo(root);
        out({
          enabled: Boolean(cfg), isolation: cfg?.isolation ?? null, skillDoc: bundledSkillDoc(), git: inGit,
          detachedHead: inGit ? git.git(root, ['symbolic-ref', '-q', 'HEAD'], { allowFail: true }) === '' : null,
          shallow: inGit ? git.git(root, ['rev-parse', '--is-shallow-repository'], { allowFail: true }) === 'true' : null,
          warnings: cfg?.guards.egressAllowlist.length && cfg.isolation !== 'remote' ? ['guards.egressAllowlist is not enforced: local and git-worktree jobs have full network access'] : [],
          daemon: cfg ? readDaemonInfo(resolve(root, cfg.stateDir))?.info ?? null : null,
        });
      } catch (e) { fail(e); }
    });
  return h;
}
