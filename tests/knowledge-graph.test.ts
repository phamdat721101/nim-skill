import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { hash, seal, recordBase, createKnowledgeHelper, KnowledgeStore, knowledgeConfigSchema, GRAPH_SEAMS } from '../src/knowledge/index.js';
import { estimateTokens } from '../src/tokens.js';
import { proposalFor, seedGraphKnowledge, temporaryKnowledge } from './knowledge-fixtures.js';

describe('versioned evidence graph', () => {
  it('keeps disabled operations write-free and rejects inconsistent configuration', () => {
    const { h } = temporaryKnowledge();
    expect(() => h.graphQuery({ origins: ['none'] })).toThrow(/disabled/);
    expect(() => h.hydrateRecords({ refs: [] })).toThrow(/disabled/);
    expect(() => h.recallLessons({ intent: 'anything' })).toThrow(/disabled/);
    expect(existsSync(h.store.root)).toBe(false);
    expect(() => createKnowledgeHelper({ learning: {} })).toThrow(/requires graph/);
  });
  it('chains mixed v1/v2 receipts without rewriting earlier bytes and validates references', async () => {
    const { h, lesson } = await seedGraphKnowledge();
    const before = h.store.snapshot(), receipt = JSON.stringify(before.receipts[0]);
    const record = lesson(), candidate = proposalFor(h, [record]);
    expect(() => h.commit({ ...candidate, schemaVersion: 1 })).toThrow(/proposal schema/);
    const bad = structuredClone(record); bad.payload.verificationRefs[0]!.receiptHash = before.receipts[0]!.receiptHash;
    expect(() => h.commit(proposalFor(h, [bad]))).toThrow(/successful evidence/);
    const result = h.commit(candidate);
    expect(result.receipt.validator).toBe('knowledge-v2');
    expect(result.receipt.previousReceiptHash).toBe(before.receipts.at(-1)!.receiptHash);
    expect(JSON.stringify(h.store.snapshot().receipts[0])).toBe(receipt);
    expect(() => h.commit({ ...candidate, schemaVersion: 3 })).toThrow(/Unsupported/);
    expect(h.commit(candidate).duplicate).toBe(true);
  });
  it('rejects mixed-version envelopes before publication even through the disabled raw store', () => {
    const { h } = temporaryKnowledge();
    const store = new KnowledgeStore(knowledgeConfigSchema.parse({ root: h.store.root }));
    const relationship = { ...recordBase('test', 'bad-edge'), schemaVersion: 2, kind: 'relationship', payload: { from: 'missing-a', to: 'missing-b', relation: 'supports', fromVersionHash: hash('a'), toVersionHash: hash('b') } };
    expect(() => store.commit({ schemaVersion: 1, projectId: store.config.projectId, idempotencyKey: 'bad-version', expectedSequence: 0, records: [relationship], sourceVersions: [], sources: {}, coverage: [] })).toThrow(/proposal schema/);
    expect(store.snapshot().sequence).toBe(0); expect(existsSync(store.path('transactions'))).toBe(false);
  });
  it('does not activate inference lessons or carry an approval through an ordinary revision', async () => {
    const { h, lesson } = await seedGraphKnowledge();
    const r = lesson(); r.status = 'active';
    expect(() => h.commit(proposalFor(h, [r]))).toThrow(/approval/);
    r.status = 'provisional'; h.commit(proposalFor(h, [r])); h.approve(r.id, 'owner', 'Reviewed evidence');
    const approved = h.store.snapshot().records.find(x => x.id === r.id)!;
    const { versionHash, ...revision } = approved;
    expect(() => h.commit(proposalFor(h, [{ ...revision, revision: revision.revision + 1 }]))).toThrow(/approval/);
    expect(() => h.loadSkill(r.id)).toThrow(/Procedure not found/);
  });
  it('traverses cycles deterministically with outgoing/incoming paths and explicit caps', async () => {
    const { h, fact } = await seedGraphKnowledge();
    const edges = [['a', 'b'], ['b', 'c'], ['c', 'a']].map(([from, to], i) => ({ ...recordBase('test', 'edge-' + i), kind: 'relationship' as const, payload: { from: from!, to: to!, relation: 'related' as const } }));
    h.commit(proposalFor(h, [fact('a'), fact('b'), fact('c'), ...edges]));
    const full = h.graphQuery({ origins: ['a'], maxDepth: 3, budget: 8000 });
    expect(full.nodes.map(n => n.id)).toEqual(['a', 'b', 'c']);
    expect(full.paths[1]!.edgeIds).toEqual(['edge-0', 'edge-1']);
    expect(h.graphQuery({ origins: ['a'], direction: 'incoming', maxDepth: 1, budget: 8000 }).nodes.map(n => n.id)).toEqual(['a', 'c']);
    const capped = h.graphQuery({ origins: ['a'], maxNodes: 1, maxEdges: 1, budget: 8000 });
    expect(capped.nodes).toHaveLength(1); expect(capped.inspectedEdges).toBe(1); expect(capped.truncated).toBe(true);
    expect(h.graphQuery({ origins: ['a'], maxDepth: 0 }).edges).toEqual([]);
    expect(() => h.graphQuery({ origins: ['a'], maxDepth: 4 })).toThrow(/bounds/);
    expect(() => h.graphQuery({ origins: ['a'], budget: 1 })).toThrow(/budget/);
    expect(full.budget.used).toBe(estimateTokens(JSON.stringify(full)));
  });
  it('supports atomic pinned edges and historical snapshots without rebinding changed endpoints', async () => {
    const { h, fact } = await seedGraphKnowledge();
    const a = fact('a'), b = fact('b');
    h.commit(proposalFor(h, [a, b, { ...recordBase('test', 'pinned'), schemaVersion: 2, kind: 'relationship', payload: { from: 'a', to: 'b', fromVersionHash: seal(a).versionHash, toVersionHash: seal(b).versionHash, relation: 'supports' } }]));
    const at = h.store.snapshot().sequence;
    const initial = h.graphQuery({ origins: ['a'], budget: 8000 }); expect(initial.edges[0]!.binding).toBe('version');
    h.commit(proposalFor(h, [{ ...fact('b', 'Changed graph claim'), revision: 2 }]));
    expect(h.graphQuery({ origins: ['a'] }).edges).toEqual([]);
    expect(h.graphQuery({ origins: ['a'], sequence: at, budget: 8000 }).edges).toHaveLength(1);
    const historical = h.hydrateRecords({ refs: [{ id: 'b', versionHash: seal(b).versionHash }], sequence: at, budget: 8000, format: 'xml' });
    expect(historical.slices[0]!.body).toEqual(b.payload); expect(historical.xml).toContain('<cite ');
    expect(historical.budget.used).toBe(estimateTokens(JSON.stringify(historical)));
  });
  it('rejects supersedes cycles atomically while permitting ordinary relation cycles', async () => {
    const { h, fact } = await seedGraphKnowledge(); const at = h.store.snapshot().sequence;
    const edges = [['a', 'b'], ['b', 'a']].map(([from, to], i) => ({ ...recordBase('test', 'e-' + i), kind: 'relationship' as const, payload: { from: from!, to: to!, relation: 'supersedes' as const } }));
    expect(() => h.commit(proposalFor(h, [fact('a'), fact('b'), ...edges]))).toThrow(/cycle/);
    expect(h.store.snapshot().sequence).toBe(at);
  });
  it('EDGE-04 rejects malformed boundaries and repairs corrupted graph projections', async () => {
    const { h, fact } = await seedGraphKnowledge(); h.commit(proposalFor(h, [fact('a')]));
    expect(() => h.graphQuery({ origins: ['a'], extra: true } as never)).toThrow(/bounds/);
    expect(() => h.hydrateRecords({ refs: [{ id: 'a', versionHash: hash('unrelated') }] })).toThrow(/visible/);
    h.graphQuery({ origins: ['a'] }); writeFileSync(h.store.path('index', 'adjacency-v2.json'), '{broken');
    const restored = h.graphQuery({ origins: ['a'], budget: 8000 });
    expect(restored.nodes[0]!.id).toBe('a'); expect(restored.warnings.join(' ')).toContain('unreadable');
    expect(JSON.parse(readFileSync(h.store.path('index', 'adjacency-v2.json'), 'utf8')).payload.sequence).toBe(h.store.snapshot().sequence);
    expect(GRAPH_SEAMS.boundary).toBe('graph:boundary');
  });
});
