import type { Command } from 'commander';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadNimJson } from '../config.js';
import { runHarnessed, HarnessExecutionError } from '../harness/runtime.js';
import { createKnowledgeHelper, KnowledgeError, packMemory, GRAPH_SEAMS, type KnowledgeHelper } from './index.js';
import type { MemoryTier } from './retrieval.js';

interface CliOptions { dir: string; root?: string; projectId?: string; }
function jsonInput(path: string): unknown {
  if (path !== '-' && statSync(path).size > 50_000_000) throw new KnowledgeError('INVALID_INPUT', 'Proposal file exceeds byte limit');
  try { return JSON.parse(readFileSync(path === '-' ? 0 : path, 'utf8')); } catch { throw new KnowledgeError('INVALID_INPUT', 'Expected a valid JSON input file'); }
}

export function registerMemoryCommands(program: Command): void {
  const group = program.command('memory').description('File-backed knowledge: ingest, validate, commit, retrieve, and consolidate.')
    .option('--dir <path>', 'workspace root', '.')
    .option('--root <path>', 'memory root relative to workspace')
    .option('--project-id <id>', 'project namespace');
  const execute = async (operation: string, action: (helper: KnowledgeHelper, dir: string) => unknown | Promise<unknown>, xmlBudget?: number, version: 1 | 2 = 1) => {
    try {
      const opts = group.opts<CliOptions>(), dir = resolve(opts.dir), harness = loadNimJson(dir);
      const configured = harness.knowledge || {};
      const helper = createKnowledgeHelper({ ...configured, root: resolve(dir, opts.root ?? configured.root ?? '.nim-memory'), projectId: opts.projectId ?? configured.projectId ?? 'default' });
      const result = await runHarnessed({
        name: 'memory-' + operation, version: '1',
        harness: { errorHandler: { retries: 0 }, memory: { verifyCache: false, priors: true, store: resolve(dir, '.nim/memory.jsonl'), sessionStore: resolve(dir, '.nim/sessions.jsonl') }, enforcer: { mode: 'strict', maxHeals: 0, strategies: [{ kind: 'result', successPath: 'ok', successValue: true }] }, logCompact: { strategy: 'errors-only', maxLines: 40, escalateOnEmpty: true } },
        execute: async () => ({ ok: true, data: await action(helper, dir) }),
      }, {}, { agentId: 'memory-cli' });
      if (xmlBudget !== undefined) {
        const data = result.output.data as { hits?: Parameters<typeof packMemory>[0]; slices?: Parameters<typeof packMemory>[0] };
        const packed = packMemory(data.hits ?? data.slices ?? [], xmlBudget);
        process.stdout.write(packed.xml + '\n');
        if (packed.omittedIds.length) process.stderr.write('nim: memory XML omitted slices to preserve the requested budget\n');
      } else process.stdout.write(JSON.stringify({ schemaVersion: version, ...result.output }) + '\n');
    } catch (e) {
      const cause = e instanceof HarnessExecutionError ? e.error.cause : e;
      const error = cause instanceof KnowledgeError ? { code: cause.code, seam: cause.seam, message: cause.message } : { code: 'INVALID_INPUT', seam: 'memory:boundary', message: 'Memory operation failed; check inputs and local filesystem access' };
      if (version === 2) error.seam = GRAPH_SEAMS[error.seam.split(':')[1] as keyof typeof GRAPH_SEAMS] ?? GRAPH_SEAMS.boundary;
      process.stdout.write(JSON.stringify({ schemaVersion: version, ok: false, error }) + '\n'); process.exitCode = 1;
    }
  };
  const graphOperation = (name: string, action: (h: KnowledgeHelper, input: unknown) => unknown) => (opts: { input: string }) => execute(name, h => action(h, jsonInput(opts.input)), undefined, 2);
  group.command('graph-query').requiredOption('--input <path>', 'graph query JSON or - for stdin').action(graphOperation('graph-query', (h, input) => h.graphQuery(input as Parameters<KnowledgeHelper['graphQuery']>[0])));
  group.command('hydrate-records').requiredOption('--input <path>', 'exact record references and pinned sequence JSON').action(graphOperation('hydrate-records', (h, input) => h.hydrateRecords(input as Parameters<KnowledgeHelper['hydrateRecords']>[0])));
  group.command('record-reuse').requiredOption('--input <path>', 'observed lesson reuse JSON').action(graphOperation('record-reuse', (h, input) => h.recordReuseOutcome(input as Parameters<KnowledgeHelper['recordReuseOutcome']>[0])));
  group.command('lessons').command('recall').requiredOption('--input <path>', 'task intent, scope and evidence JSON').action(graphOperation('lesson-recall', (h, input) => h.recallLessons(input as Parameters<KnowledgeHelper['recallLessons']>[0])));
  group.command('learn').requiredOption('--session <id>').option('--task <id>').option('--sequence <n>').option('--budget <n>', 'packet budget', '2000').option('--recipe <version>', 'synthesis recipe', 'lesson-v1').action((opts: { session: string; task?: string; sequence?: string; budget: string; recipe: string }) => execute('learn', h => h.learn({ sessionId: opts.session, taskId: opts.task, sequence: opts.sequence === undefined ? undefined : Number(opts.sequence), budget: Number(opts.budget), recipeVersion: opts.recipe }), undefined, 2));
  group.command('ingest').argument('<path-or-url>').option('--repository', 'ingest a bounded Git tracked-file corpus').action((path: string, opts: { repository?: boolean }) => execute('ingest', async (helper, dir) => {
    const locator = /^https?:\/\//i.test(path) ? path : resolve(dir, path);
    if (opts.repository) {
      const { proposal, packets, ...result } = await helper.ingestRepository(locator);
      return { ...result, packets: packets.map(({ proposal: _, ...packet }) => packet), ...(proposal ? { proposalId: helper.propose(proposal).proposalId } : { unchanged: true }) };
    }
    const { proposal, ...packet } = await helper.ingest(locator);
    return [{ ...packet, ...(proposal ? { proposalId: helper.propose(proposal).proposalId } : { unchanged: true }) }];
  }));
  group.command('propose').requiredOption('--input <path>', 'candidate JSON file, or - for stdin').action((opts: { input: string }) => execute('propose', h => { const result = h.propose(jsonInput(opts.input)); return { proposalId: result.proposalId }; }));
  group.command('commit').requiredOption('--proposal <id>', 'validated proposal ID').action((opts: { proposal: string }) => execute('commit', h => h.commitProposal(opts.proposal)));
  group.command('approve').argument('<record-id>').requiredOption('--actor <identity>', 'approving user identity').requiredOption('--reason <text>', 'approval rationale').action((id: string, opts: { actor: string; reason: string }) => execute('approve', h => h.approve(id, opts.actor, opts.reason)));
  group.command('query').argument('<intent>').option('--tier <tier>', 'all, semantic, episodic, procedural', 'all').option('--top-k <n>', 'candidate count', '5').option('--budget <n>', 'estimated-token budget', '2000').option('--sequence <n>', 'pinned snapshot').option('--include-provisional', 'include provisional inferences').option('--format <format>', 'json or xml', 'json')
    .action((query: string, opts: { tier: MemoryTier; topK: string; budget: string; sequence?: string; includeProvisional?: boolean; format: string }) => execute('query', h => {
      if (!['json', 'xml'].includes(opts.format)) throw new KnowledgeError('INVALID_INPUT', 'Unknown output format');
      return h.query(query, { tier: opts.tier, topK: Number(opts.topK), budget: Number(opts.budget), sequence: opts.sequence !== undefined ? Number(opts.sequence) : undefined, includeProvisional: opts.includeProvisional });
    }, opts.format === 'xml' ? Number(opts.budget) : undefined));
  group.command('hydrate').argument('<ids...>').option('--budget <n>', 'estimated-token budget', '2000').option('--sequence <n>', 'pinned snapshot').option('--include-provisional').option('--format <format>', 'json or xml', 'json')
    .action((ids: string[], opts: { budget: string; sequence?: string; includeProvisional?: boolean; format: string }) => execute('hydrate', h => {
      if (!['json', 'xml'].includes(opts.format)) throw new KnowledgeError('INVALID_INPUT', 'Unknown output format');
      return h.hydrate(ids, { budget: Number(opts.budget), sequence: opts.sequence !== undefined ? Number(opts.sequence) : undefined, includeProvisional: opts.includeProvisional });
    }, opts.format === 'xml' ? Number(opts.budget) : undefined));
  group.command('graph').argument('<id>').requiredOption('--relationship <relation>', 'supports, contradicts, supersedes, related').option('--depth <n>', 'maximum three', '1')
    .action((id: string, opts: { relationship: Parameters<KnowledgeHelper['traverse']>[1]; depth: string }) => execute('graph', h => h.traverse(id, opts.relationship, Number(opts.depth))));
  group.command('reflect').requiredOption('--session <id>').option('--budget <n>', 'estimated-token budget', '2000').action((opts: { session: string; budget: string }) => execute('reflect', h => h.reflect(opts.session, Number(opts.budget))));
  group.command('consolidate').requiredOption('--session <id>').option('--input <path>', 'host-synthesized cited proposal JSON').action((opts: { session: string; input?: string }) => execute('consolidate', h => h.consolidate(opts.session, opts.input ? jsonInput(opts.input) : undefined)));
  group.command('record-episode').requiredOption('--input <path>', 'host lifecycle evidence JSON').action((opts: { input: string }) => execute('record-episode', h => h.recordEpisode(jsonInput(opts.input) as Parameters<KnowledgeHelper['recordEpisode']>[0])));
  group.command('research').argument('<intent>').action((intent: string) => execute('research', h => h.research(intent)));
  group.command('import').requiredOption('--file <path>', 'legacy memory/log or edited view').option('--edited-view', 'create a provisional proposal from edited Markdown').action((opts: { file: string; editedView?: boolean }) => execute('import', (h, dir) => opts.editedView ? h.importEdit(resolve(dir, opts.file)) : h.importLog(resolve(dir, opts.file))));
  group.command('handoff').requiredOption('--session <id>').requiredOption('--input <path>', 'HandoffInput JSON').option('--context-tokens <n>', 'current estimated context tokens', '150000').option('--context-limit <n>').action((opts: { session: string; input: string; contextTokens: string; contextLimit?: string }) => execute('handoff', (h, dir) => h.handoff({ sessionId: opts.session, state: jsonInput(opts.input) as Parameters<KnowledgeHelper['handoff']>[0]['state'], workspaceRoot: dir, contextTokens: Number(opts.contextTokens), contextLimit: opts.contextLimit ? Number(opts.contextLimit) : undefined })));
  const skills = group.command('skill');
  skills.command('headers').action(() => execute('skill-headers', h => h.skillHeaders()));
  skills.command('load').argument('<id>').action((id: string) => execute('skill-load', h => h.loadSkill(id)));
  group.command('rebuild').action(() => execute('rebuild', h => h.rebuild()));
  group.command('recover').action(() => execute('recover', h => h.recover()));
}
