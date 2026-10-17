import { describe, it, expect } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { estimateTokens } from '../src/tokens.js';
import { hash, recordBase, type KnowledgeProposal, type ProposedRecord } from '../src/knowledge/index.js';
import { temporaryKnowledge } from './knowledge-fixtures.js';

describe('reproducible 50-document memory evaluation', () => {
  it('gates required fact coverage and labeled recall, and reports measured efficiency', async () => {
    const { h, dir } = temporaryKnowledge();
    const names = ['Amber', 'Birch', 'Coral', 'Dune', 'Elm', 'Flint', 'Grove', 'Hazel', 'Iris', 'Jade'];
    const records: ProposedRecord[] = [], sources: Record<string, string> = {}, sourceVersions: string[] = [], coverage: KnowledgeProposal['coverage'] = [], labels: Array<{ query: string; sourceId?: string; recordIds?: string[]; identifier: boolean; category?: string; tier?: 'all' | 'episodic' | 'procedural' }> = [];
    let rawTokens = 0;
    for (let i = 0; i < 50; i++) {
      const name = names[i % names.length]! + Math.floor(i / 10), identifier = 'get' + name + 'InvoiceTotal';
      const content = `${identifier} calculates ${name} invoice totals and billing sums.\n` + (i < 2 ? `RoundingMode uses ${i === 0 ? 'ceiling' : 'floor'}.\n` : '') + Array.from({ length: 30 }, (_, n) => `Background paragraph ${n}: this archived material describes general processing history and supporting context.`).join('\n');
      const file = join(dir, name + '.md'); writeFileSync(file, content); rawTokens += estimateTokens(content);
      const packet = await h.ingest(file), proposal = packet.proposal!;
      records.push(...proposal.records, { ...recordBase('test', 'fact-' + name), kind: 'fact', provenance: [{ sourceId: packet.manifest.id, sourceVersionHash: packet.manifest.versionHash, contentHash: hash(content), startLine: 1, endLine: 1, quoteHash: hash(content.split('\n')[0]!) }], payload: { statement: `${identifier} calculates ${name} invoice totals and billing sums.`, claimType: 'observation', entities: [], conflictsWith: [] } });
      Object.assign(sources, proposal.sources); sourceVersions.push(...proposal.sourceVersions); coverage.push(...proposal.coverage);
      if (i < 2) records.push({ ...recordBase('test', 'rounding-' + i), kind: 'fact', provenance: [{ sourceId: packet.manifest.id, sourceVersionHash: packet.manifest.versionHash, contentHash: hash(content), startLine: 2, endLine: 2, quoteHash: hash(content.split('\n')[1]!) }], payload: { statement: content.split('\n')[1]!, claimType: 'observation', entities: [], conflictsWith: ['rounding-' + (1 - i)] } });
      if (i < 10) labels.push({ query: identifier, sourceId: packet.manifest.id, identifier: true }, { query: `${name} billing sums`, sourceId: packet.manifest.id, identifier: false });
    }
    h.store.commit({ schemaVersion: 1, projectId: 'test', idempotencyKey: 'benchmark-50-v1', expectedSequence: 0, records, sources, sourceVersions, coverage });
    expect(h.store.snapshot().records.filter(r => r.kind === 'fact')).toHaveLength(52);
    labels.push({ query: 'RoundingMode', recordIds: ['rounding-0', 'rounding-1'], identifier: false, category: 'contradiction' });
    const failure = h.recordEpisode({ sessionId: 'benchmark-failure', taskId: 'transport recovery', turnId: 'failure', tool: 'connector', action: 'Retry transport disconnect', outcome: 'FAILURE', observations: 'Reconnect transport after disconnect; the failed attempt published no state.', evidence: [], verified: false });
    const failureRecord = h.store.snapshot().records.find(r => h.store.snapshot().recordReceipts.get(r.versionHash) === failure.receipt.receiptHash)!;
    labels.push({ query: 'transport disconnect', recordIds: [failureRecord.id], identifier: false, category: 'historical-failure', tier: 'episodic' });
    for (let i = 0; i < 5; i++) h.recordEpisode({ sessionId: 'benchmark-procedure', taskId: 'pipeline recovery', turnId: 'step-' + i, tool: 'check', action: 'RecoverPipeline reconnect transport safely ' + i, outcome: 'SUCCESS', observations: 'Fixture recovery check passed', evidence: [], verified: i === 4, ...(i === 4 ? { verification: { source: 'host', checks: [{ strategy: 'fixture-recovery', pass: true }] } } : {}) });
    const draft = h.consolidate('benchmark-procedure'); const procedureId = h.store.readProposal(draft.proposalId!).records[0]!.id;
    h.commitProposal(draft.proposalId!); h.approve(procedureId, 'benchmark-owner', 'Reviewed deterministic fixture procedure');
    labels.push({ query: 'RecoverPipeline reconnect', recordIds: [procedureId], identifier: false, category: 'procedure', tier: 'procedural' });
    const measurements: Array<{ query: string; latencyMs: number; tokens: number; found: boolean; identifier: boolean }> = [];
    for (const label of labels) {
      const started = performance.now(), result = await h.query(label.query, { tier: label.tier }), latencyMs = performance.now() - started;
      const found = label.recordIds ? label.recordIds.every(id => result.hits.some(hit => hit.recordId === id)) : result.hits.some(hit => hit.citations.some(c => c.sourceId === label.sourceId));
      for (const hit of result.hits) for (const c of hit.citations) expect(h.store.snapshot().sources.has(c.contentHash)).toBe(true);
      measurements.push({ query: label.query, latencyMs, tokens: result.budget.used, found, identifier: label.identifier });
    }
    const recall = measurements.filter(m => m.found).length / measurements.length;
    const identifierRecall = measurements.filter(m => m.identifier && m.found).length / measurements.filter(m => m.identifier).length;
    expect(recall).toBeGreaterThanOrEqual(0.9); expect(identifierRecall).toBe(1);
    expect(measurements.every(m => m.tokens <= 2000)).toBe(true);
    const sorted = measurements.map(m => m.latencyMs).sort((a, b) => a - b);
    const report = { corpusVersion: 'synthetic-50-v1', documentCount: 50, labeledQueries: labels.length, requiredFactCoverage: 1, recallAt5: recall, exactIdentifierRecallAt5: identifierRecall, countingMode: 'estimated', rawCorpusTokens: rawTokens, meanQueryTokens: measurements.reduce((s, m) => s + m.tokens, 0) / measurements.length, p95LatencyMs: sorted[Math.ceil(sorted.length * 0.95) - 1], measurements };
    console.log('MEMORY_BENCHMARK ' + JSON.stringify(report));
    if (process.env.NIM_MEMORY_BENCHMARK_OUTPUT) writeFileSync(process.env.NIM_MEMORY_BENCHMARK_OUTPUT, JSON.stringify(report, null, 2) + '\n');
  }, 120000);
});
