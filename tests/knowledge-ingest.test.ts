import { describe, it, expect } from 'vitest';
import { writeFileSync, existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { normalizeSource, parseCsv } from '../src/knowledge/ingest.js';
import { hash } from '../src/knowledge/index.js';
import { temporaryKnowledge } from './knowledge-fixtures.js';

describe('grounded source ingestion', () => {
  it('normalizes text, JSON, CSV and transcripts without losing source units', async () => {
    const { h, dir } = temporaryKnowledge();
    const fixtures = [['notes.md', 'Alpha\r\nBeta', 2], ['rows.json', '[{"value":1},{"value":2}]', 2], ['rows.csv', 'a,b\n"one,two","multi\nline"\nthree,four\n', 2], ['meeting.vtt', 'WEBVTT\n\n00:01.000 --> 00:02.000\nHello', 3]] as const;
    for (const [name, content, units] of fixtures) {
      writeFileSync(join(dir, name), content); const packet = await h.ingest(join(dir, name));
      expect(packet.manifest.kind).toBe('source');
      if (packet.manifest.kind !== 'source') throw Error('source');
      expect(packet.manifest.payload.unitCount).toBe(units); expect(packet.manifest.payload.originalHash).toBe(hash(Buffer.from(content)));
      expect(packet.chunks.every(c => c.citation.sourceVersionHash === packet.manifest.versionHash)).toBe(true);
      h.commit(packet.proposal!);
    }
    expect(h.store.snapshot().sequence).toBe(4);
  });
  it('handles unchanged and changed source revisions without overwriting old citations', async () => {
    const { h, dir } = temporaryKnowledge(); const file = join(dir, 'source.txt'); writeFileSync(file, 'first');
    const first = await h.ingest(file); h.commit(first.proposal!);
    expect((await h.ingest(file)).proposal).toBeNull();
    writeFileSync(file, 'second'); const second = await h.ingest(file); h.commit(second.proposal!);
    expect(h.store.snapshot().history.filter(r => r.id === first.manifest.id).map(r => r.revision)).toEqual([1, 2]);
    expect(h.store.snapshot().sources.get(hash('first'))).toBe('first');
  });
  it('bounds extraction packets even for a huge single line', async () => {
    const { h, dir } = temporaryKnowledge(); const path = join(dir, 'large.txt'); writeFileSync(path, 'x'.repeat(10000) + '\n' + 'small\n'.repeat(2000));
    const packet = await h.ingest(path, { maxPacketTokens: 1000 });
    expect(packet.omittedChunks).toBeGreaterThan(0); expect(packet.chunks[0]?.truncated).toBe(true);
    expect(JSON.stringify(packet.chunks).length).toBeLessThanOrEqual(4000);
    expect(existsSync(h.store.root)).toBe(false);
  });
  it('rejects malformed, binary, empty, oversized, secret, credential and linked sources', async () => {
    expect(() => parseCsv('a,b\n"bad')).toThrow(/quote/);
    expect(() => parseCsv('a,b\nx')).toThrow(/width/);
    expect(() => normalizeSource(Buffer.from('{bad'), '.json')).toThrow(/JSON/);
    expect(() => normalizeSource(Buffer.from([0, 1]), '.txt')).toThrow(/UTF-8/);
    expect(() => normalizeSource(Buffer.from(' '), '.txt')).toThrow(/empty/);
    const { h, dir } = temporaryKnowledge({ maxSourceBytes: 50 });
    for (const [name, content] of [['.env', 'x'], ['big.txt', 'x'.repeat(51)], ['keys.json', '{"password":"dont-store-this"}']] as const) {
      const path = join(dir, name); writeFileSync(path, content); await expect(h.ingest(path)).rejects.toThrow();
    }
    writeFileSync(join(dir, 'original.txt'), 'hello'); symlinkSync(join(dir, 'original.txt'), join(dir, 'linked.txt'));
    await expect(h.ingest(join(dir, 'linked.txt'))).rejects.toThrow(/excluded/); expect(h.store.snapshot().sequence).toBe(0);
    mkdirSync(join(dir, 'credentials')); writeFileSync(join(dir, 'credentials', 'notes.txt'), 'credential material'); symlinkSync(join(dir, 'credentials'), join(dir, 'public'));
    await expect(h.ingest(join(dir, 'public', 'notes.txt'))).rejects.toThrow(/excluded/);
  });
  it('requires explicit adapters and enforces deadline/shape/transport policy', async () => {
    const { h, dir } = temporaryKnowledge({ timeoutMs: 5 }); const path = join(dir, 'scan.pdf'); writeFileSync(path, '%PDF');
    await expect(h.ingest(path)).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    await expect(h.ingest(path, { adapter: { parse: () => new Promise(() => {}) } })).rejects.toMatchObject({ code: 'TIMEOUT' });
    await expect(h.ingest(path, { adapter: { parse: async () => ({ invalid: true }) as never } })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    const packet = await h.ingest(path, { adapter: { parse: async () => ({ content: 'Page 1: extracted table', sourceType: 'pdf', parser: 'host-ocr-v1', unitCount: 1, warnings: ['OCR requires source review'] }) } });
    expect(packet.manifest.kind).toBe('source');
    await expect(h.ingest('https://example.com/file')).rejects.toThrow(/policy/);
    const remote = temporaryKnowledge({ network: true, allowedHosts: ['example.com'], timeoutMs: 5 }).h;
    await expect(remote.ingest('https://example.com/file')).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    await expect(remote.ingest('https://example.com/file?api_key=hidden')).rejects.toThrow(/query/);
    await expect(remote.ingest('https://example.com/file', { adapter: { parse: async () => { throw Error('network drop'); } } })).rejects.toThrow(/adapter/);
    expect(remote.store.snapshot().sequence).toBe(0);
  });
  it('ingests tracked repository sources, retains Git revision, and excludes generated files', async () => {
    const { h, dir } = temporaryKnowledge(); const repo = join(dir, 'repo'); mkdirSync(repo);
    execFileSync('git', ['init', repo], { stdio: 'ignore' }); writeFileSync(join(repo, 'source.ts'), 'export const answer = 42;'); writeFileSync(join(repo, 'second.ts'), 'export const other = 7;');
    mkdirSync(join(repo, 'dist')); writeFileSync(join(repo, 'dist/generated.js'), 'generated');
    execFileSync('git', ['-C', repo, 'add', '.']); execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture'], { stdio: 'ignore' });
    const result = await h.ingestRepository(repo); expect(result.revision).toMatch(/^[a-f0-9]{40}$/); expect(result.packets).toHaveLength(2); expect(result.excluded).toBe(1);
    expect(result.proposal?.records).toHaveLength(2); h.commit(result.proposal!);
    expect(h.store.snapshot().sequence).toBe(1);
  });
  it('EDGE-01: a transport drop cannot publish a source', async () => {
    const { h } = temporaryKnowledge({ network: true, allowedHosts: ['example.com'] });
    await expect(h.ingest('https://example.com/doc', { adapter: { parse: async () => { throw Error('network drop'); } } })).rejects.toMatchObject({ code: 'ADAPTER_FAILED', seam: 'memory:transport' });
    expect(h.store.snapshot().sequence).toBe(0);
  });
  it('EDGE-02: a timed-out parser cannot publish a source', async () => {
    const { h, dir } = temporaryKnowledge({ timeoutMs: 25 }); const path = join(dir, 'scan.pdf'); writeFileSync(path, '%PDF');
    await expect(h.ingest(path, { adapter: { parse: () => new Promise(() => {}) } })).rejects.toMatchObject({ code: 'TIMEOUT', seam: 'memory:timeout' });
    expect(h.store.snapshot().sequence).toBe(0);
  });
  it('retains grounded OCR page and bounding-box metadata separately from content', async () => {
    const { h, dir } = temporaryKnowledge(); const path = join(dir, 'scan.pdf'); writeFileSync(path, '%PDF');
    const packet = await h.ingest(path, { adapter: { parse: async () => ({ content: 'Invoice total: 12', sourceType: 'pdf', parser: 'host-ocr-v1', unitCount: 1, warnings: [], metadata: { confidence: 0.9, locations: [{ startLine: 1, endLine: 1, page: 1, bbox: [0, 0, 100, 50] }] } }) } });
    expect(packet.chunks[0]?.citation.locator).toEqual({ page: 1, bbox: [0, 0, 100, 50] }); h.commit(packet.proposal!);
  });
});
