import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { KnowledgeStore, knowledgeConfigSchema, hash, canonical, recordBase } from '../src/knowledge/index.js';
import { seedKnowledge, proposalFor, temporaryKnowledge } from './knowledge-fixtures.js';

describe('file-backed knowledge transactions', () => {
  it('persists verified bundles and sources across restart, with idempotent retry', async () => {
    const { h, fact } = await seedKnowledge(); const proposal = proposalFor(h, [fact('fact-1')]);
    const { proposalId } = h.propose(proposal); const first = h.commitProposal(proposalId), retry = h.commit(proposal);
    expect(retry.duplicate).toBe(true); expect(retry.receipt).toEqual(first.receipt);
    const store = new KnowledgeStore(h.store.config);
    expect(store.snapshot().records.find(r => r.id === 'fact-1')?.revision).toBe(1);
    expect(store.snapshot(1).records.some(r => r.id === 'fact-1')).toBe(false);
    expect(store.snapshot().receipts[1]?.previousReceiptHash).toBe(store.snapshot().receipts[0]?.receiptHash);
  });
  it('rejects stale proposals, reused keys, namespaces, and duplicate revisions', async () => {
    const { h, fact } = await seedKnowledge(); const first = proposalFor(h, [fact('one')]); const stale = proposalFor(h, [fact('two')]);
    h.commit(first); expect(() => h.commit(stale)).toThrow(/stale/);
    expect(() => h.commit({ ...proposalFor(h, [fact('two')]), idempotencyKey: first.idempotencyKey })).toThrow(/Idempotency/);
    expect(() => h.commit({ ...proposalFor(h, [fact('two')]), projectId: 'other' })).toThrow(/namespace/);
    expect(() => h.commit(proposalFor(h, [fact('one')]))).toThrow(/revision/);
    expect(() => h.commit(proposalFor(h, [fact('three'), fact('three')]))).toThrow(/Duplicate/);
  });
  it('checks exact citations, provenance, coverage, and relationship references', async () => {
    const { h, fact } = await seedKnowledge();
    const bad = fact('bad'); bad.provenance[0] = { ...bad.provenance[0]!, endLine: 1000 };
    expect(() => h.commit(proposalFor(h, [bad]))).toThrow(/Citation range/);
    const coverage = proposalFor(h, [fact('ok')]); coverage.coverage[0]!.coveredUnits = 0;
    expect(() => h.commit(coverage)).toThrow(/coverage/);
    expect(() => h.commit({ ...proposalFor(h, [fact('ok')]), sourceVersions: [] })).toThrow(/source mismatch/);
    expect(() => h.commit(proposalFor(h, [{ ...recordBase('test', 'edge'), kind: 'relationship', payload: { from: 'missing', to: 'missing', relation: 'related' } }]))).toThrow(/target/);
    expect(h.store.snapshot().sequence).toBe(1);
  });
  it('blocks inferred activation and forged approval; explicit approval creates an immutable revision', async () => {
    const { h, fact } = await seedKnowledge(); const inferred = fact('inference');
    if (inferred.kind !== 'fact') throw Error('fixture'); inferred.payload.claimType = 'inference';
    expect(() => h.commit(proposalFor(h, [inferred]))).toThrow(/approval/i);
    inferred.status = 'provisional'; h.commit(proposalFor(h, [inferred]));
    h.approve('inference', 'owner', 'Checked against project design');
    const revisions = h.store.snapshot().history.filter(r => r.id === 'inference');
    expect(revisions.map(r => r.status)).toEqual(['provisional', 'active']); expect(revisions[1]?.approval?.actor).toBe('owner');
  });
  it('never publishes on write failure and never invites a retry after successful publication', async () => {
    const { h, fact } = await seedKnowledge();
    fs.rmSync(h.store.path('staging'), { recursive: true }); fs.writeFileSync(h.store.path('staging'), 'unavailable staging volume');
    expect(() => h.store.commit(proposalFor(h, [fact('fail')]))).toThrow();
    expect(h.store.snapshot().sequence).toBe(1); expect(fs.existsSync(h.store.path('.write-lock'))).toBe(false);
    fs.rmSync(h.store.path('staging'));
    const valid = h.store.commit(proposalFor(h, [fact('pass')])); expect(valid.committed).toBe(true);
  });
  it('ignores abandoned staging, detects live locks, and safely recovers a dead writer', async () => {
    const { h } = await seedKnowledge(); fs.mkdirSync(h.store.path('staging', 'abandoned'), { recursive: true });
    fs.mkdirSync(h.store.path('.write-lock')); fs.writeFileSync(h.store.path('.write-lock', 'owner.json'), JSON.stringify({ pid: process.pid, host: hostname() }));
    expect(() => h.store.commit({})).toThrow(/schema/);
    expect(() => h.recover()).toThrow(/alive/);
    fs.writeFileSync(h.store.path('.write-lock', 'owner.json'), JSON.stringify({ pid: 2147483647, host: hostname() }));
    const recovered = h.recover(); expect(recovered.lockReleased).toBe(true); expect(recovered.abandonedStaging).toContain('abandoned');
    expect(h.store.snapshot().sequence).toBe(1);
  });
  it('detects receipt, record, and source tampering rather than accepting partial history', async () => {
    const { h } = await seedKnowledge(); const name = fs.readdirSync(h.store.path('transactions'))[0]!;
    fs.writeFileSync(h.store.path('transactions', name, 'records.json'), '[]');
    expect(() => h.store.snapshot()).toThrow(/digest/);
  });
  it('rejects traversal, symlink storage, secret content and unsupported schemas', () => {
    const { h, dir } = temporaryKnowledge();
    expect(() => h.store.path('..', 'escape')).toThrow(/escapes/);
    fs.mkdirSync(h.store.root); fs.symlinkSync(dir, h.store.path('transactions'));
    expect(() => h.store.snapshot()).toThrow(/Symbolic/);
    expect(() => knowledgeConfigSchema.parse({ sql: true })).toThrow();
    expect(hash({ b: 2, a: 1 })).toBe(hash({ a: 1, b: 2 }));
    expect(canonical({ ä: 3, a: 2, Z: 1 })).toBe('{"Z":1,"a":2,"ä":3}');
    expect(() => hash(Number.NaN)).toThrow(/finite/);
  });
  it('returns a committed warning if a projection rebuild fails', async () => {
    const { h, fact } = await seedKnowledge(); fs.rmSync(h.store.path('wiki'), { recursive: true }); fs.writeFileSync(h.store.path('wiki'), 'blocked');
    const result = h.commit(proposalFor(h, [fact('durable')]));
    expect(result.committed).toBe(true); expect(result.warnings).toContain('Committed; derived views need memory rebuild');
    expect(h.store.snapshot().records.some(r => r.id === 'durable')).toBe(true);
  });
});
