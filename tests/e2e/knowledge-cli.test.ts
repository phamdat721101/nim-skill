import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createKnowledgeHelper, hash, recordBase } from '../../src/knowledge/index.js';
import { proposalFor, temporaryKnowledge } from '../knowledge-fixtures.js';

const entry = process.env.NIM_MEMORY_CLI ? resolve(process.env.NIM_MEMORY_CLI) : resolve('src/cli.ts');
const loader = entry.endsWith('.ts') ? ['--import', 'tsx'] : [];
function command(dir: string, args: string[], input?: unknown) {
  const p = spawnSync(process.execPath, [...loader, entry, 'memory', '--dir', dir, '--project-id', 'test', ...args], { cwd: process.cwd(), input: input ? JSON.stringify(input) : undefined, encoding: 'utf8', timeout: 30000 });
  if (p.error) throw p.error;
  return { code: p.status, stdout: p.stdout, stderr: p.stderr, json: p.stdout.trim().startsWith('{') ? JSON.parse(p.stdout) : undefined };
}

describe('memory CLI end-to-end delivery', () => {
  it('ingests, rejects bad citations, commits, restarts, retrieves, skillifies, hands off, and rebuilds', async () => {
    const { dir, h } = temporaryKnowledge(); writeFileSync(join(dir, 'guide.md'), 'Refresh tokens use atomic Redis SETNX.');
    const ingested = command(dir, ['ingest', 'guide.md']); expect(ingested.code).toBe(0);
    const source = ingested.json.data[0]; expect(JSON.stringify(ingested.json)).not.toContain('"sources"');
    expect(command(dir, ['commit', '--proposal', source.proposalId]).json.data.committed).toBe(true);
    const fact = { ...recordBase('test', 'refresh-policy'), kind: 'fact' as const, provenance: [source.chunks[0].citation], payload: { statement: 'getRefreshToken uses Redis SETNX.', entities: [], claimType: 'observation' as const, conflictsWith: [] } };
    const bad = structuredClone(fact); bad.provenance[0]!.quoteHash = hash('wrong');
    const rejected = command(dir, ['propose', '--input', '-'], proposalFor(h, [bad])); expect(rejected.code).toBe(1); expect(rejected.json.error.code).toBe('INVALID_CITATION'); expect(rejected.json.error.seam).toBe('memory:boundary');
    const proposed = command(dir, ['propose', '--input', '-'], proposalFor(h, [fact])); expect(proposed.code).toBe(0);
    expect(command(dir, ['commit', '--proposal', proposed.json.data.proposalId]).code).toBe(0);
    const queried = command(dir, ['query', 'get refresh token']); expect(queried.code).toBe(0); expect(queried.json.data.hits[0].recordId).toBe(fact.id);
    const hydrated = command(dir, ['hydrate', queried.json.data.hits[0].id, '--format', 'xml']); expect(hydrated.stdout).toContain('<cite ');
    for (let i = 0; i < 5; i++) {
      const episode = { sessionId: 'e2e-session', taskId: 'refresh', turnId: 'turn-' + i, tool: 'check', action: 'Check refresh flow step ' + i, outcome: 'SUCCESS', observations: 'Verified task outcome', evidence: [], verified: i === 4, ...(i === 4 ? { verification: { source: 'host', checks: [{ strategy: 'refresh-e2e', pass: true }] } } : {}) };
      expect(command(dir, ['record-episode', '--input', '-'], episode).code).toBe(0);
    }
    const consolidated = command(dir, ['consolidate', '--session', 'e2e-session']); expect(consolidated.json.data.status).toBe('DRAFTED');
    const candidate = h.store.readProposal(consolidated.json.data.proposalId), skillId = candidate.records[0]!.id;
    expect(command(dir, ['commit', '--proposal', consolidated.json.data.proposalId]).code).toBe(0);
    expect(command(dir, ['skill', 'load', skillId]).code).toBe(1);
    expect(command(dir, ['approve', skillId, '--actor', 'owner', '--reason', 'Reviewed working refresh flow']).code).toBe(0);
    expect(command(dir, ['skill', 'load', skillId]).json.data.body.steps).toHaveLength(5);
    const inputPath = join(dir, 'handoff.json'); writeFileSync(inputPath, JSON.stringify({ goal: 'Refresh task', output: 'E2E verified', next: 'Resume from committed memory' }));
    expect(command(dir, ['handoff', '--session', 'e2e-session', '--input', inputPath]).json.data.status).toBe('HANDOFF_REQUIRED');
    expect(command(dir, ['handoff', '--session', 'e2e-session', '--input', inputPath]).json.data.appended).toBe(false);
    expect(command(dir, ['research', 'Inspect the refresh flow']).json.data.status).toBe('HANDOFF_REQUIRED');
    rmSync(h.store.path('index'), { recursive: true }); expect(command(dir, ['rebuild']).code).toBe(0);
    const restarted = createKnowledgeHelper(h.store.config); expect((await restarted.query('get refresh token')).hits.some(r => r.recordId === fact.id)).toBe(true);
    expect(readFileSync(h.store.path('wiki', 'INDEX.md'), 'utf8')).toContain('[[refresh-policy]]');
  }, 120000);

  it('EDGE-03: competing processes cannot publish stale state', async () => {
    const { h, dir } = temporaryKnowledge(); const file = join(dir, 'source.md'); writeFileSync(file, 'A concurrent source');
    const packet = await h.ingest(file), proposal = h.propose(packet.proposal!);
    // Hold the same on-disk lock a real writer owns, then verify the child process refuses it.
    mkdirSync(h.store.path('.write-lock'));
    expect(command(dir, ['commit', '--proposal', proposal.proposalId]).json.error.code).toBe('LOCKED');
    rmSync(h.store.path('.write-lock'), { recursive: true });
    expect(command(dir, ['commit', '--proposal', proposal.proposalId]).code).toBe(0);
    expect(command(dir, ['commit', '--proposal', proposal.proposalId]).json.data.duplicate).toBe(true);
    expect(h.store.snapshot().sequence).toBe(1);
  }, 30000);

  it('EDGE-05: an interrupted writer leaves no visible partial transaction', async () => {
    const { dir, h } = temporaryKnowledge();
    const childCode = `const fs=require('node:fs');fs.mkdirSync(${JSON.stringify(h.store.path('staging', 'crashed'))},{recursive:true});fs.writeFileSync(${JSON.stringify(h.store.path('staging', 'crashed', 'records.json'))},'[');process.kill(process.pid,'SIGKILL');`;
    const killed = spawnSync(process.execPath, ['-e', childCode], { encoding: 'utf8' }); expect(killed.signal).toBe('SIGKILL');
    expect(command(dir, ['query', 'unfinished source']).json.data.hits).toEqual([]);
    const recovered = command(dir, ['recover']); expect(recovered.code).toBe(0); expect(recovered.json.data.abandonedStaging).toContain('crashed');
    expect(h.store.snapshot().sequence).toBe(0);
  }, 30000);
});
