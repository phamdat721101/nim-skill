import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createKnowledgeHelper, hash, recordBase } from '../src/knowledge/index.js';
import { runHarnessed } from '../src/harness/runtime.js';
import { resolveConfig } from '../src/config.js';
import { seedKnowledge, proposalFor, temporaryKnowledge } from './knowledge-fixtures.js';

describe('portable memory context and lifecycle', () => {
  it('preserves stable prefix bytes across ten turns, including a concurrent knowledge update', async () => {
    const { h, fact } = await seedKnowledge(); const session = h.context('Fixed project rules', 'Pinned approved specification');
    const initial = JSON.stringify(session.assemble().payload.slice(0, 2));
    for (let i = 0; i < 10; i++) {
      session.append('Turn ' + i);
      if (i === 5) h.commit(proposalFor(h, [fact('new-fact')]));
      expect(JSON.stringify(session.assemble().payload.slice(0, 2))).toBe(initial);
      expect(session.assemble().payload).toHaveLength(3 + i);
    }
    const payload = session.assemble().payload; payload[0]!.text = 'Mutated externally';
    expect(session.assemble().payload[0]?.text).toBe('Fixed project rules');
    expect(session.snapshotSequence).toBe(1); expect(() => h.context('x'.repeat(400), '', 10)).toThrow(/budget/);
  });
  it('validates isolated research citations and rejects overflow instead of truncating', async () => {
    const { h, citation } = await seedKnowledge();
    expect((await h.research('Inspect Redis decisions')).status).toBe('HANDOFF_REQUIRED');
    const summary = { claims: [{ claim: 'SETNX is atomic', evidence: 'The source says atomic SETNX', exactCitations: [citation] }] };
    const result = await h.research('Inspect Redis decisions', { research: async () => summary }); expect(result.status).toBe('COMPLETE');
    await expect(h.research('Inspect Redis decisions', { research: async () => summary, countTokens: () => 501 })).rejects.toThrow(/500/);
    await expect(h.research('Inspect Redis decisions', { research: async () => ({ claims: [{ ...summary.claims[0]!, exactCitations: [{ ...citation, quoteHash: hash('wrong') }] }] }) })).rejects.toThrow(/citation/i);
    await expect(h.research('Inspect Redis decisions', { research: async () => ({ claims: [{ ...summary.claims[0]!, exactCitations: [{ ...citation, locator: { page: 999 } }] }] }) })).rejects.toThrow(/location/);
    await expect(h.research('Inspect Redis decisions', { research: async () => summary, countTokens: () => -1 })).rejects.toThrow(/count/);
  });
  it('appends only changed handoff state, uses host window limits, and reports unsupported restart', async () => {
    const { h, dir } = temporaryKnowledge(); const input = { sessionId: 'session-1', state: { goal: 'Build memory', output: 'Records committed', next: 'Test query' }, workspaceRoot: dir, contextTokens: 750, contextLimit: 1000 };
    const first = await h.handoff(input); expect(first).toEqual({ status: 'HANDOFF_REQUIRED', appended: true, threshold: 750 });
    expect((await h.handoff(input)).appended).toBe(false);
    expect((readFileSync(join(dir, 'docs/state/active_session.md'), 'utf8').match(/## Session /g) ?? []).length).toBe(1);
    expect((await h.handoff({ ...input, contextTokens: 749 })).status).toBe('CONTINUE');
    let restarted = false; await h.handoff({ ...input, state: { ...input.state, next: 'Resume task' } }, { restart: async () => { restarted = true; } });
    expect(restarted).toBe(true);
    expect((await h.handoff(input)).appended).toBe(true);
  });
  it('records reusable task outcomes, drafts only verified five-step trajectories, and requires skill approval', async () => {
    const { h } = temporaryKnowledge();
    for (let i = 0; i < 5; i++) h.recordEpisode({ sessionId: 'session-1', taskId: 'task-1', turnId: 'turn-' + i, tool: 'test', action: 'Check task step ' + i, outcome: 'SUCCESS', observations: 'Task check passed', evidence: [], verified: i === 4, ...(i === 4 ? { verification: { source: 'host', checks: [{ strategy: 'test', pass: true }] } } : {}) });
    const first = h.consolidate('session-1'); expect(first.status).toBe('DRAFTED'); expect(h.consolidate('session-1').proposalId).toBe(first.proposalId);
    h.recordEpisode({ sessionId: 'unrelated-session', taskId: 'other', turnId: 'other', tool: 'tool', action: 'unrelated step', outcome: 'SUCCESS', observations: '', evidence: [], verified: false });
    const refreshed = h.consolidate('session-1'); expect(refreshed.proposalId).not.toBe(first.proposalId);
    expect(h.skillHeaders()).toEqual([]); const candidate = h.store.readProposal(refreshed.proposalId!); const id = candidate.records[0]!.id;
    h.commitProposal(refreshed.proposalId!); expect(() => h.loadSkill(id)).toThrow(/approved/);
    h.approve(id, 'owner', 'Reviewed successful test trajectory');
    expect(h.skillHeaders()).toHaveLength(1); expect(h.loadSkill(id).body.steps).toHaveLength(5);
    expect(h.context('Rules', '').assemble().payload[1]?.text).toContain(id);
  });
  it('does not skillify a failed or unverified task, or accept forged verification checks', () => {
    const { h } = temporaryKnowledge();
    for (let i = 0; i < 5; i++) h.recordEpisode({ sessionId: 'unverified', taskId: 'task', turnId: 't-' + i, tool: 'tool', action: 'step', outcome: 'SUCCESS', observations: '', evidence: [], verified: false });
    expect(h.consolidate('unverified').status).toBe('NO_ELIGIBLE_TRAJECTORY');
    expect(() => h.recordEpisode({ sessionId: 'unverified', taskId: 'task', turnId: 'bad', tool: 'tool', action: 'step', outcome: 'SUCCESS', observations: '', evidence: [], verified: true })).toThrow(/verification/);
  });
  it('accepts grounded host synthesis only as a provisional correction', async () => {
    const { h, fact } = await seedKnowledge();
    h.recordEpisode({ sessionId: 'reflection', taskId: 'fix retry', turnId: 'failure', tool: 'connector', action: 'Reconnect failed', outcome: 'FAILURE', observations: 'Read source before retry', evidence: [], verified: false });
    const packet = h.reflect('reflection', 1000); expect(packet.episodes).toHaveLength(1); expect(packet.estimatedTokens).toBeLessThanOrEqual(1000);
    const correction = fact('correction'); correction.status = 'provisional';
    const proposed = h.consolidate('reflection', proposalFor(h, [correction])); expect(proposed.status).toBe('PROPOSED');
    h.commitProposal(proposed.proposalId!); expect((await h.query('SETNX')).hits.some(r => r.recordId === 'correction')).toBe(false);
    expect((await h.query('SETNX', { includeProvisional: true })).hits.some(r => r.recordId === 'correction')).toBe(true);
    expect(() => h.consolidate('reflection', proposalFor(h, [fact('unsafe-rule')]))).toThrow(/provisional/);
  });
  it('injects knowledge only when enabled and captures harness success/failure with strict checks', async () => {
    const { h } = temporaryKnowledge(); const config = { root: h.store.root, projectId: 'test', captureEpisodes: true };
    let sawKnowledge = false;
    const result = await runHarnessed({ name: 'proof-task', version: '1', harness: { knowledge: config, enforcer: { mode: 'strict', maxHeals: 0, strategies: [{ kind: 'nonempty' }] } }, execute: (_, ctx) => { sawKnowledge = !!ctx.knowledge; return { passed: true }; } }, {}, { agentId: 'tester' });
    expect(result.verified).toBe(true); expect(sawKnowledge).toBe(true);
    await expect(runHarnessed({ name: 'failure-task', version: '1', harness: { knowledge: config }, execute: () => { throw Error('Task failed'); } }, {}, { agentId: 'tester' })).rejects.toThrow(/Task failed/);
    expect(h.store.snapshot().records.filter(r => r.kind === 'episode').map(r => r.payload.outcome)).toEqual(['SUCCESS', 'FAILURE']);
    const { dir } = temporaryKnowledge();
    const ctx = { agentId: 'disabled' };
    await runHarnessed({ name: 'bare', version: '1', harness: { knowledge: false }, execute: (_, c) => { expect(c).toBe(ctx); expect(c.knowledge).toBeUndefined(); return { value: 1 }; } }, {}, ctx);
    expect(resolveConfig({}).knowledge).toBeNull(); expect(existsSync(join(dir, '.nim-memory'))).toBe(false);
  });
});
