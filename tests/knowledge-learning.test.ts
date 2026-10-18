import { describe, it, expect } from 'vitest';
import { createKnowledgeHelper, hash, recordBase, GRAPH_SEAMS, type ProposedRecord } from '../src/knowledge/index.js';
import { estimateTokens } from '../src/tokens.js';
import { proposalFor, seedGraphKnowledge } from './knowledge-fixtures.js';

const request = { intent: 'Avoid ERR_GRAPH_VERSION when hydrateRecords', tool: 'memory', identifiers: ['hydrateRecords'], errorCodes: ['ERR_GRAPH_VERSION'], stack: ['typescript'], environmentVersions: { node: '20' }, budget: 8000 };
describe('evidence backed lesson learning', () => {
  it('proposes from observed work, keeps inferences provisional, and separates applicability from relevance', async () => {
    const { h, lesson } = await seedGraphKnowledge();
    const candidate = lesson();
    const learned = await h.learn({ sessionId: 'learning-session' }, { synthesizeLessons: async () => proposalFor(h, [candidate]) });
    expect(learned.status).toBe('PROPOSED'); expect(h.store.snapshot().records.some(r => r.kind === 'lesson')).toBe(false);
    h.commitProposal(learned.proposalId!);
    expect(h.recallLessons(request).hits).toEqual([]);
    const provisional = h.recallLessons({ ...request, includeProvisional: true }); expect(provisional.hits[0]!.applicability).toBe('uncertain');
    h.approve(candidate.id, 'owner', 'Reviewed the version mismatch and fix');
    const recalled = h.recallLessons(request); expect(recalled.hits[0]!.applicability).toBe('applicable');
    expect(recalled.budget.used).toBe(estimateTokens(JSON.stringify(recalled)));
    expect(h.recallLessons({ ...request, identifiers: ['hydrate'] }).hits).toEqual([]);
    expect(h.recallLessons({ ...request, environmentVersions: { node: '22' } }).hits).toEqual([]);
    expect(h.recallLessons({ ...request, environmentVersions: {} }).hits[0]!.applicability).toBe('uncertain');
  });
  it('matches scope and all trigger dimensions, with host grounded preconditions', async () => {
    const { h, lesson, citation } = await seedGraphKnowledge(); const record = lesson();
    record.payload.trigger.pathGlobs = ['src/**']; record.payload.preconditions = ['Snapshot exists'];
    h.commit(proposalFor(h, [record])); h.approve(record.id, 'owner', 'Reviewed scoped lesson');
    const approved = h.store.snapshot().records.find(r => r.id === record.id)!;
    const good = { ...request, paths: ['src/knowledge/graph.ts'] };
    expect(h.recallLessons(good).hits[0]!.applicability).toBe('uncertain');
    const assessment = { lesson: { id: approved.id, versionHash: approved.versionHash }, index: 0, result: 'pass' as const, evidence: [citation] };
    expect(h.recallLessons({ ...good, assessments: [assessment] }).hits[0]!.applicability).toBe('applicable');
    expect(h.recallLessons({ ...good, paths: ['tests/graph.test.ts'], assessments: [assessment] }).hits).toEqual([]);
    expect(() => h.recallLessons({ ...good, assessments: [assessment, assessment] })).toThrow(/identity or index/);
    expect(() => h.recallLessons({ ...good, assessments: [{ ...assessment, evidence: [{ ...citation, quoteHash: hash('wrong') }] }] })).toThrow(/citation/i);
    expect(() => h.recallLessons({ ...good, paths: ['../elsewhere'] })).toThrow(/request/);
  });
  it('preserves conflict evidence and exact historical hydration after approval changes', async () => {
    const { h, lesson, fact } = await seedGraphKnowledge(); const record = lesson();
    h.commit(proposalFor(h, [record])); h.approve(record.id, 'owner', 'Reviewed');
    const approved = h.store.snapshot().records.find(r => r.id === record.id)!; const at = h.store.snapshot().sequence;
    h.commit(proposalFor(h, [fact('counterexample', 'A different version has different behavior'), { ...record, id: 'other-lesson', payload: { ...record.payload, counterexamples: [] } }]));
    h.commit(proposalFor(h, [{ ...record, revision: 3, payload: { ...record.payload, counterexamples: [{ id: 'counterexample', versionHash: h.store.snapshot().records.find(r => r.id === 'counterexample')!.versionHash }] } }]));
    expect(h.hydrateRecords({ refs: [{ id: approved.id, versionHash: approved.versionHash }], sequence: at, budget: 8000 }).slices[0]!.ref.versionHash).toBe(approved.versionHash);
    h.approve(record.id, 'owner', 'Reviewed conflicting evidence');
    expect(h.recallLessons(request).hits[0]!.conflictRefs[0]!.id).toBe('counterexample');
    expect(h.recallLessons(request).hits[0]!.applicability).toBe('uncertain');
  });
  it('resumes synthesis jobs without inventing steps or activating rules', async () => {
    const { h, lesson } = await seedGraphKnowledge(); let calls = 0;
    const host = { synthesizeLessons: async () => { calls++; return proposalFor(h, [lesson()]); } };
    const first = await h.learn({ sessionId: 'learning-session' }, host);
    expect((await h.learn({ sessionId: 'learning-session' }, host)).proposalId).toBe(first.proposalId); expect(calls).toBe(1);
    h.recordEpisode({ sessionId: 'unrelated', taskId: 'other', turnId: 't', action: 'Other work', tool: 'test', outcome: 'SUCCESS', observations: '', evidence: [], verified: false });
    const resumed = await h.learn({ sessionId: 'learning-session' }, host); expect(resumed.proposalId).not.toBe(first.proposalId); expect(calls).toBe(1);
    h.commitProposal(resumed.proposalId!); expect(h.skillHeaders()).toEqual([]);
    const afterCommit = await h.learn({ sessionId: 'learning-session' }, host);
    expect(afterCommit.proposalId).toBe(resumed.proposalId);
    expect(h.commitProposal(afterCommit.proposalId!).duplicate).toBe(true);
    expect(h.consolidate('learning-session').status).toBe('NO_ELIGIBLE_TRAJECTORY');
    const active = lesson('unsafe'); active.status = 'active';
    await expect(h.learn({ sessionId: 'learning-session', recipeVersion: 'unsafe' }, { synthesizeLessons: async () => proposalFor(h, [active]) })).rejects.toThrow(/provisional/);
    expect(h.store.snapshot().records.find(r => r.id === 'unsafe')).toBeUndefined();
  });
  it('retrieves tool, action and path-only triggers without lexical overlap in the statement', async () => {
    const { h, lesson } = await seedGraphKnowledge();
    for (const [name, trigger, query] of [
      ['tool', { tool: 'memory', identifiers: [], errorCodes: [], pathGlobs: [] }, { tool: 'memory' }],
      ['action', { action: 'snapshotCheck', identifiers: [], errorCodes: [], pathGlobs: [] }, { action: 'snapshotCheck' }],
      ['path', { identifiers: [], errorCodes: [], pathGlobs: ['special/**'] }, { paths: ['special/check.ts'] }],
      ['wildcard', { identifiers: [], errorCodes: [], pathGlobs: ['**'] }, { paths: ['src/check.ts'] }],
    ] as const) {
      const r = lesson('only-' + name); r.payload.statement = 'Pin snapshots'; r.payload.failureClass = 'version';
      r.payload.trigger = { ...trigger, identifiers: [], errorCodes: [], pathGlobs: [...trigger.pathGlobs] }; r.payload.scope.stack = []; r.payload.scope.versionConstraints = [];
      h.commit(proposalFor(h, [r])); h.approve(r.id, 'owner', 'Reviewed single dimension trigger');
      const recalled = h.recallLessons({ intent: 'safety', ...query, budget: 8000 });
      expect(recalled.hits.some(hit => hit.ref.id === r.id && hit.applicability === 'applicable')).toBe(true);
    }
  });
  it('does not rebind stale pinned contradictions or disclose hidden conflict references', async () => {
    const { h, lesson, fact } = await seedGraphKnowledge(); const r = lesson();
    h.commit(proposalFor(h, [r, fact('contradiction')])); h.approve(r.id, 'owner', 'Reviewed');
    const lessonVersion = h.store.snapshot().records.find(x => x.id === r.id)!;
    const other = h.store.snapshot().records.find(x => x.id === 'contradiction')!;
    h.commit(proposalFor(h, [{ ...recordBase('test', 'pinned-conflict'), schemaVersion: 2, kind: 'relationship', payload: { from: r.id, to: other.id, fromVersionHash: lessonVersion.versionHash, toVersionHash: other.versionHash, relation: 'contradicts' } }]));
    expect(h.recallLessons(request).hits[0]!.applicability).toBe('uncertain');
    h.commit(proposalFor(h, [{ ...fact(other.id, 'A changed claim'), revision: 2 }]));
    const latest = h.recallLessons(request); expect(latest.hits[0]!.applicability).toBe('applicable'); expect(latest.hits[0]!.conflictRefs).toEqual([]);
    expect(h.graphQuery({ origins: [r.id], budget: 8000 }).edges).toEqual([]);
    h.commit(proposalFor(h, [{ ...recordBase('test', 'unpinned-conflict'), kind: 'relationship', payload: { from: r.id, to: other.id, relation: 'contradicts' } }, { ...fact(other.id), revision: 3, status: 'retracted' }]));
    const hidden = h.recallLessons(request); expect(hidden.hits[0]!.applicability).toBe('uncertain'); expect(hidden.hits[0]!.conflictRefs).toEqual([]); expect(hidden.warnings.join(' ')).toContain('Hidden');
  });
  it('records reuse events idempotently and rejects foreign versions and forged verification', async () => {
    const { h, lesson, ref, success } = await seedGraphKnowledge(); const record = lesson(); h.commit(proposalFor(h, [record])); h.approve(record.id, 'owner', 'Reviewed');
    const approved = h.store.snapshot().records.find(r => r.id === record.id)!;
    const event = { eventId: 'reuse-task-1', lesson: ref(approved), episode: ref(success), applicability: 'applicable' as const, outcome: 'avoided' as const, reason: 'Fresh pinned-version check passed', verificationRefs: record.payload.verificationRefs };
    const saved = h.recordReuseOutcome(event); expect(h.recordReuseOutcome(event).receipt.receiptHash).toBe(saved.receipt.receiptHash);
    expect(() => h.recordReuseOutcome({ ...event, reason: 'Changed evidence' })).toThrow(/identity/);
    expect(() => h.recordReuseOutcome({ ...event, eventId: 'bad', lesson: { ...event.lesson, versionHash: hash('foreign') } })).toThrow(/visible/);
    const reloaded = createKnowledgeHelper(h.store.config); expect(reloaded.recallLessons(request).hits[0]!.ref.id).toBe(approved.id);
    expect(h.store.snapshot().records.filter(r => r.kind === 'reuse-outcome')).toHaveLength(1);
  });
  it('EDGE-01 returns explicit host handoff and catches adapter failures without a canonical write', async () => {
    const { h } = await seedGraphKnowledge(); const at = h.store.snapshot().sequence;
    const result = await h.learn({ sessionId: 'learning-session' }); expect(result.status).toBe('HANDOFF_REQUIRED'); expect(result.warnings.join(' ')).toContain(GRAPH_SEAMS.transport);
    await expect(h.learn({ sessionId: 'learning-session' }, { synthesizeLessons: async () => { throw Error('adapter dropped'); } })).rejects.toMatchObject({ code: 'ADAPTER_FAILED' });
    expect(h.store.snapshot().sequence).toBe(at);
    expect((await h.learn({ sessionId: 'missing' })).status).toBe('NO_ELIGIBLE_EVIDENCE');
    await expect(h.learn({ sessionId: 'learning-session', budget: 1 })).rejects.toThrow(/budget/);
  });
  it('EDGE-02 aborts synthesis at the deadline without publishing late results', async () => {
    const { h, lesson } = await seedGraphKnowledge(); const timed = createKnowledgeHelper({ ...h.store.config, timeoutMs: 10 }); const at = h.store.snapshot().sequence;
    let aborted = false;
    await expect(timed.learn({ sessionId: 'learning-session' }, { synthesizeLessons: ({ signal }) => new Promise(resolve => { signal.addEventListener('abort', () => { aborted = true; resolve(proposalFor(h, [lesson()])); }); }) })).rejects.toMatchObject({ code: 'TIMEOUT', message: expect.stringContaining('graph:timeout') });
    expect(aborted).toBe(true); expect(h.store.snapshot().sequence).toBe(at); expect(GRAPH_SEAMS.timeout).toBe('graph:timeout');
  });
});
