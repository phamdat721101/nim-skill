import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hash, recordBase, type ProposedRecord } from '../../src/knowledge/index.js';
import { runHarnessed } from '../../src/harness/runtime.js';
import { proposalFor, seedGraphKnowledge, temporaryKnowledge } from '../knowledge-fixtures.js';

const entry = process.env.NIM_MEMORY_CLI ? resolve(process.env.NIM_MEMORY_CLI) : resolve('src/cli.ts');
const loader = entry.endsWith('.ts') ? ['--import', 'tsx'] : [];
function command(dir: string, args: string[], input?: unknown) {
  const p = spawnSync(process.execPath, [...loader, entry, 'memory', '--dir', dir, '--project-id', 'test', ...args], { cwd: process.cwd(), input: input === undefined ? undefined : JSON.stringify(input), encoding: 'utf8', timeout: 30000 });
  if (p.error) throw p.error;
  return { code: p.status, stdout: p.stdout, stderr: p.stderr, json: p.stdout.trim().startsWith('{') ? JSON.parse(p.stdout) : undefined };
}
function configure(dir: string) { writeFileSync(join(dir, 'nim.json'), JSON.stringify({ harness: { knowledge: { projectId: 'test', graph: {}, learning: {}, captureEpisodes: false } } })); }
const request = { intent: 'avoid ERR_GRAPH_VERSION hydrateRecords', tool: 'memory', identifiers: ['hydrateRecords'], errorCodes: ['ERR_GRAPH_VERSION'], stack: ['typescript'], environmentVersions: { node: '20' }, budget: 8000 };

describe('graph memory installed CLI lifecycle', () => {
  it('E2E-01/02/03/05/08: learns from failure, approves separately, retrieves evidence, verifies reuse and restarts', async () => {
    const { dir, h, lesson, ref, success } = await seedGraphKnowledge(); configure(dir);
    const handoff = command(dir, ['learn', '--session', 'learning-session']); expect(handoff.code).toBe(0); expect(handoff.json.schemaVersion).toBe(2); expect(handoff.json.data.status).toBe('HANDOFF_REQUIRED');
    const candidate = lesson();
    const proposed = command(dir, ['propose', '--input', '-'], proposalFor(h, [candidate])); expect(proposed.code).toBe(0);
    expect(command(dir, ['commit', '--proposal', proposed.json.data.proposalId]).code).toBe(0);
    expect(command(dir, ['lessons', 'recall', '--input', '-'], request).json.data.hits).toEqual([]);
    expect(command(dir, ['approve', candidate.id, '--actor', 'owner', '--reason', 'Reviewed exact failure and verification evidence']).code).toBe(0);
    const queried = command(dir, ['lessons', 'recall', '--input', '-'], request); expect(queried.code).toBe(0); expect(queried.json.data.hits[0].applicability).toBe('applicable');
    const lessonRef = queried.json.data.hits[0].ref;
    const source = h.store.snapshot().records.find(r => r.id === candidate.provenance[0]!.sourceId)!;
    const approved = h.store.snapshot().records.find(r => r.id === lessonRef.id)!;
    const edge: ProposedRecord = { ...recordBase('test', 'evidence-edge'), schemaVersion: 2, kind: 'relationship', payload: { from: approved.id, to: source.id, fromVersionHash: approved.versionHash, toVersionHash: source.versionHash, relation: 'supports' } };
    h.commit(proposalFor(h, [edge])); const at = h.store.snapshot().sequence;
    const graph = command(dir, ['graph-query', '--input', '-'], { origins: [approved.id], sequence: at, budget: 8000 }); expect(graph.code).toBe(0); expect(graph.json.data.edges[0].binding).toBe('version');
    const hydrated = command(dir, ['hydrate-records', '--input', '-'], { refs: [lessonRef], sequence: at, budget: 8000, format: 'xml' }); expect(hydrated.code).toBe(0); expect(hydrated.json.data.xml).toContain('<cite ');
    expect(command(dir, ['lessons', 'recall', '--input', '-'], { ...request, stack: ['rust'] }).json.data.hits).toEqual([]);
    expect(command(dir, ['skill', 'load', candidate.id]).code).toBe(1);
    for (let i = 0; i < 5; i++) h.recordEpisode({ sessionId: 'reuse-proof', taskId: 'reuse-task', turnId: 'step-' + i, action: 'Verify pinned snapshot step ' + i, tool: 'test', outcome: 'SUCCESS', observations: 'Exact version proof passed', evidence: [], verified: true, verification: { source: 'host', checks: [{ strategy: 'pinned-version-proof', pass: true }] } });
    const skill = h.consolidate('reuse-proof'); expect(skill.status).toBe('DRAFTED'); const skillId = h.store.readProposal(skill.proposalId!).records[0]!.id;
    expect(command(dir, ['commit', '--proposal', skill.proposalId!]).code).toBe(0); expect(command(dir, ['skill', 'load', skillId]).code).toBe(1);
    expect(command(dir, ['approve', skillId, '--actor', 'owner', '--reason', 'Reviewed successful parameterized replay']).code).toBe(0); expect(command(dir, ['skill', 'load', skillId]).code).toBe(0);
    const fresh = await runHarnessed({ name: 'verified-lesson-reuse', version: '1', harness: { errorHandler: { retries: 0 }, memory: { verifyCache: false, store: join(dir, '.nim/verify.jsonl') }, knowledge: { ...h.store.config, captureEpisodes: true }, enforcer: { mode: 'strict', maxHeals: 0, strategies: [{ kind: 'result', successPath: 'sameVersion', successValue: true }] } }, execute: (_, ctx) => {
      const proof = ctx.knowledge!.hydrateRecords({ refs: [lessonRef], sequence: at, budget: 8000 });
      return { sameVersion: proof.slices[0]?.versionHash === lessonRef.versionHash };
    } }, {}, { agentId: 'graph-e2e', sessionId: 'fresh-reuse-proof' });
    expect(fresh.verified).toBe(true);
    const proofEpisode = h.store.snapshot().records.find(r => r.kind === 'episode' && r.payload.tool === 'verified-lesson-reuse')!;
    const proofReceipt = h.store.snapshot().recordReceipts.get(proofEpisode.versionHash)!;
    const reused = { eventId: 'reuse-after-fresh-proof', lesson: lessonRef, episode: ref(proofEpisode), applicability: 'applicable', outcome: 'avoided', reason: 'Fresh verification established exact citation preservation', verificationRefs: [{ episode: ref(proofEpisode), receiptHash: proofReceipt }] };
    const first = command(dir, ['record-reuse', '--input', '-'], reused); expect(first.code).toBe(0);
    expect(command(dir, ['record-reuse', '--input', '-'], reused).json.data.duplicate).toBe(true);
    expect(command(dir, ['record-reuse', '--input', '-'], { ...reused, reason: 'different evidence' }).json.error.code).toBe('CONFLICT');
    // Subsequent record revisions cannot change the pinned earlier query/hydration.
    const { versionHash, approval, ...previous } = approved;
    h.commit(proposalFor(h, [{ ...previous, revision: previous.revision + 1, status: 'retracted' }]));
    expect(command(dir, ['lessons', 'recall', '--input', '-'], request).json.data.hits).toEqual([]);
    expect(command(dir, ['hydrate-records', '--input', '-'], { refs: [lessonRef], sequence: at, budget: 8000 }).json.data.slices[0].ref).toEqual(lessonRef);
  }, 120000);

  it('EDGE-03 refuses stale proposals and forged approvals without partial canonical state', async () => {
    const { h, dir, lesson } = await seedGraphKnowledge(); configure(dir); const candidate = lesson();
    const p = command(dir, ['propose', '--input', '-'], proposalFor(h, [candidate])); expect(p.code).toBe(0);
    h.recordEpisode({ sessionId: 'other', taskId: 'other', turnId: 'other', action: 'Concurrent write', tool: 'test', outcome: 'SUCCESS', observations: '', verified: false, evidence: [] });
    const at = h.store.snapshot().sequence;
    expect(command(dir, ['commit', '--proposal', p.json.data.proposalId]).json.error.code).toBe('CONFLICT');
    const forged = { ...candidate, status: 'active', approval: { actor: 'owner', reason: 'forged', at: new Date().toISOString() } };
    expect(command(dir, ['propose', '--input', '-'], proposalFor(h, [forged as ProposedRecord])).json.error.code).toBe('APPROVAL_REQUIRED');
    expect(h.store.snapshot().sequence).toBe(at);
    h.commit(proposalFor(h, [candidate]));
    const committedLesson = h.store.snapshot().records.find(r => r.id === candidate.id)!;
    const success = h.store.snapshot().records.find(r => r.kind === 'episode' && r.payload.outcome === 'SUCCESS')!;
    const outcome = { eventId: 'state-seam-proof', lesson: { id: committedLesson.id, versionHash: committedLesson.versionHash }, episode: { id: success.id, versionHash: success.versionHash }, applicability: 'uncertain', outcome: 'unknown', reason: 'State seam test', verificationRefs: [] };
    expect(command(dir, ['record-reuse', '--input', '-'], outcome).code).toBe(0);
    expect(command(dir, ['record-reuse', '--input', '-'], { ...outcome, reason: 'different' }).json.error.seam).toBe('graph:state');
    const bad = command(dir, ['record-reuse', '--input', '-'], { eventId: 'foreign', lesson: { id: 'foreign', versionHash: hash('foreign') } });
    expect(bad.json.error.seam).toBe('graph:boundary'); expect(bad.code).toBe(1);
  }, 30000);

  it('EDGE-05 kills actual writers before and after publication and repairs the projection', async () => {
    const { h, dir, lesson } = await seedGraphKnowledge(); configure(dir);
    const moduleUrl = pathToFileURL(join(dirname(entry), entry.endsWith('.ts') ? 'index.ts' : 'index.js')).href;
    for (const phase of ['before', 'after']) {
      const candidate = proposalFor(h, [lesson('crash-' + phase)]), file = join(dir, 'crash-proposal.json'); writeFileSync(file, JSON.stringify(candidate));
      const code = `const fs=require('node:fs');const original=fs.renameSync;fs.renameSync=function(a,b){if(String(b).includes('/transactions/')){if(${JSON.stringify(phase)}==='before')process.kill(process.pid,'SIGKILL');original(a,b);process.kill(process.pid,'SIGKILL');}return original(a,b);};require('node:module').syncBuiltinESMExports();import(${JSON.stringify(moduleUrl)}).then(m=>m.createKnowledgeHelper(${JSON.stringify(h.store.config)}).commit(JSON.parse(fs.readFileSync(${JSON.stringify(file)},'utf8'))));`;
      const at = h.store.snapshot().sequence;
      const killed = spawnSync(process.execPath, [...loader, '-e', code], { encoding: 'utf8', timeout: 30000 }); expect(killed.signal, killed.stderr).toBe('SIGKILL');
      expect(h.store.snapshot().sequence).toBe(at + (phase === 'after' ? 1 : 0));
      expect(command(dir, ['recover']).code).toBe(0);
      const saved = h.commit(candidate); expect(saved.duplicate).toBe(phase === 'after');
    }
    h.graphQuery({ origins: ['crash-after'], includeProvisional: true, budget: 8000 });
    writeFileSync(h.store.path('index', 'adjacency-v2.json'), '{}');
    const repaired = command(dir, ['graph-query', '--input', '-'], { origins: ['crash-after'], includeProvisional: true, budget: 8000 });
    expect(repaired.code).toBe(0); expect(repaired.json.data.warnings.join(' ')).toContain('rebuilt');
    expect(repaired.json.data.warnings.join(' ')).toContain('graph:publication');
  }, 60000);

  it('EDGE-04/E2E-04/07 preserves disabled behavior and structured boundaries with no graph writes', () => {
    const { h, dir } = temporaryKnowledge();
    const disabled = command(dir, ['graph-query', '--input', '-'], { origins: ['a'] }); expect(disabled.code).toBe(1); expect(disabled.json.schemaVersion).toBe(2); expect(disabled.json.error.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(h.store.snapshot().sequence).toBe(0);
    configure(dir);
    for (const input of [{ origins: [] }, { origins: ['a'], maxDepth: 4 }, { origins: ['a'], maxNodes: 1.5 }, { origins: ['a'], budget: 1 }]) {
      const rejected = command(dir, ['graph-query', '--input', '-'], input);
      expect(rejected.code).toBe(1); expect(rejected.json.error.seam).toBe('graph:boundary');
    }
    expect(command(dir, ['query', 'absent']).json.schemaVersion).toBe(1);
  }, 30000);
});
