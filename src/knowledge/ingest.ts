import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { z } from 'zod';
import { estimateTokens } from '../tokens.js';
import { assertNoSecrets } from '../security/secrets.js';
import { hash, KnowledgeError, recordBase, seal, sourceMetadataSchema, type Citation, type KnowledgeProposal, type KnowledgeRecord } from './schema.js';
import { assertSafeText, type KnowledgeStore } from './store.js';

export interface NormalizedSource {
  content: string;
  sourceType: string;
  parser: string;
  unitCount: number;
  warnings: string[];
  metadata?: z.infer<typeof sourceMetadataSchema>;
}
const normalizedSchema = z.object({ content: z.string().min(1), sourceType: z.string().min(1), parser: z.string().min(1), unitCount: z.number().int().nonnegative(), warnings: z.array(z.string()), metadata: sourceMetadataSchema.optional() }).strict();
export interface SourceAdapter {
  /** Remote adapters must verify TLS, pin/validate destination addresses, and reject redirects outside this URL. */
  parse(input: { locator: string; bytes?: Uint8Array; signal: AbortSignal; maxBytes: number }): Promise<NormalizedSource>;
}
export interface IngestOptions { adapter?: SourceAdapter; signal?: AbortSignal; maxPacketTokens?: number; repository?: { root: string; revision: string; path: string }; }
export interface ExtractionChunk { id: string; startLine: number; endLine: number; preview: string; truncated: boolean; citation: Citation; }
type SourceProposal = Extract<KnowledgeProposal, { schemaVersion: 1 }>;
export interface IngestionPacket {
  schemaVersion: 1;
  manifest: KnowledgeRecord;
  chunks: ExtractionChunk[];
  omittedChunks: number;
  candidateSchema: 'knowledge-proposal-v1';
  proposal: SourceProposal | null;
}

/** CSV parser retains quoted commas/newlines and rejects malformed/ragged rows. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], field = '', quoted = false, closed = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') { quoted = false; closed = true; }
      else field += c;
      continue;
    }
    if (c === '"') { if (field || closed) throw new KnowledgeError('INVALID_INPUT', 'Malformed CSV quoting'); quoted = true; }
    else if (c === ',' || c === '\n') {
      row.push(field); field = ''; closed = false;
      if (c === '\n') { rows.push(row); row = []; }
    } else { if (closed) throw new KnowledgeError('INVALID_INPUT', 'Malformed CSV quoting'); field += c; }
  }
  if (quoted) throw new KnowledgeError('INVALID_INPUT', 'Unterminated CSV quote');
  if (field || row.length || closed) { row.push(field); rows.push(row); }
  if (!rows.length || rows.some(r => r.length !== rows[0]!.length)) throw new KnowledgeError('INVALID_INPUT', 'CSV row width mismatch');
  return rows;
}

export function normalizeSource(bytes: Uint8Array, extension: string): NormalizedSource {
  const buffer = Buffer.from(bytes);
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (buffer.includes(0) || !Buffer.from(buffer.toString('utf8')).equals(buffer)) throw new KnowledgeError('INVALID_INPUT', 'Source must be valid UTF-8 text');
  assertSafeText(text);
  if (!text.trim()) throw new KnowledgeError('INVALID_INPUT', 'Source is empty');
  if (extension === '.json' || extension === '.jsonl') {
    let data: unknown;
    try { data = extension === '.jsonl' ? text.split('\n').filter(l => l.trim()).map(l => JSON.parse(l)) : JSON.parse(text); } catch { throw new KnowledgeError('INVALID_INPUT', 'Malformed JSON source'); }
    assertNoSecrets(data);
    return { content: JSON.stringify(data, null, 2), sourceType: extension.slice(1), parser: 'json-v1', unitCount: Array.isArray(data) ? data.length : 1, warnings: [] };
  }
  if (extension === '.csv') {
    const rows = parseCsv(text);
    return { content: JSON.stringify({ columns: rows[0], rows: rows.slice(1) }, null, 2), sourceType: 'csv', parser: 'csv-v1', unitCount: rows.length - 1, warnings: [] };
  }
  if (!['.md', '.txt', '.vtt', '.srt', '.ts', '.tsx', '.js', '.jsx', '.py', '.go', '.rs', '.sol', '.yaml', '.yml', '.toml', '.sh', '.html', '.css'].includes(extension)) throw new KnowledgeError('CAPABILITY_UNAVAILABLE', 'This source format requires a host parser adapter');
  return { content: text, sourceType: ['.vtt', '.srt'].includes(extension) ? 'transcript' : extension.slice(1), parser: 'text-v1', unitCount: text.split('\n').filter(l => l.trim()).length, warnings: ['Coverage counts source units, not semantic completeness'] };
}

export async function withDeadline<T>(task: (signal: AbortSignal) => Promise<T>, timeoutMs: number, parent?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  parent?.addEventListener('abort', abort, { once: true });
  if (parent?.aborted) controller.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const interrupted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new KnowledgeError('TIMEOUT', 'Adapter cancelled or timed out'));
      controller.signal.addEventListener('abort', onAbort, { once: true });
      if (controller.signal.aborted) onAbort();
      timer = setTimeout(() => controller.abort(), timeoutMs);
    });
    return await Promise.race([Promise.resolve().then(() => { if (controller.signal.aborted) throw new KnowledgeError('TIMEOUT', 'Adapter cancelled'); return task(controller.signal); }), interrupted]);
  } finally { if (timer) clearTimeout(timer); if (onAbort) controller.signal.removeEventListener('abort', onAbort); parent?.removeEventListener('abort', abort); }
}

export function extractionChunks(source: KnowledgeRecord, content: string): ExtractionChunk[] {
  if (source.kind !== 'source') throw new KnowledgeError('INVALID_INPUT', 'Expected source record');
  const lines = content.split('\n'), chunks: ExtractionChunk[] = [];
  for (let start = 0; start < lines.length;) {
    let end = start + 1, chars = lines[start]!.length;
    while (end < lines.length && end - start < 200 && chars + lines[end]!.length + 1 <= 1600) { chars += lines[end]!.length + 1; end++; }
    const quote = lines.slice(start, end).join('\n');
    const citation: Citation = { sourceId: source.id, sourceVersionHash: source.versionHash, contentHash: source.payload.contentHash, startLine: start + 1, endLine: end, quoteHash: hash(quote) };
    const location = source.payload.metadata?.locations.find(l => l.startLine <= start + 1 && l.endLine >= end);
    if (location) { const { startLine: _, endLine: __, ...locator } = location; citation.locator = locator; }
    chunks.push({ id: hash(citation), startLine: start + 1, endLine: end, preview: quote.slice(0, 1600), truncated: quote.length > 1600, citation });
    start = end;
  }
  return chunks;
}

export async function ingestSource(store: KnowledgeStore, locator: string, options: IngestOptions = {}): Promise<IngestionPacket> {
  let bytes: Uint8Array | undefined, normalized: NormalizedSource, safeLocator = locator;
  const remote = /^https?:\/\//i.test(locator);
  if (remote) {
    const url = new URL(locator);
    if (!store.config.network || url.protocol !== 'https:' || url.username || url.password || !store.config.allowedHosts.includes(url.hostname) || url.port && url.port !== '443' || /^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|\[|172\.(1[6-9]|2\d|3[01])\.)/i.test(url.hostname)) throw new KnowledgeError('INVALID_INPUT', 'Remote source is not allowed by transport policy');
    if (url.search || url.hash) throw new KnowledgeError('INVALID_INPUT', 'Remote source query strings and fragments are not persisted');
    safeLocator = url.href;
  } else {
    const path = resolve(locator);
    const canonicalPath = realpathSync(path);
    const excluded = /(^|[\/\\])(\.env(?:\.[^\/\\]*)?|\.git|node_modules|credentials|id_rsa|id_ed25519)([\/\\]|$)/i;
    if (excluded.test(path) || excluded.test(canonicalPath) || lstatSync(path).isSymbolicLink() || !statSync(path).isFile()) throw new KnowledgeError('INVALID_INPUT', 'Credential, linked, or non-file source is excluded');
    if (statSync(path).size > store.config.maxSourceBytes) throw new KnowledgeError('INVALID_INPUT', 'Source exceeds byte limit');
    bytes = readFileSync(path);
    safeLocator = canonicalPath;
  }
  if (options.adapter) {
    let candidate: unknown;
    try { candidate = await withDeadline(signal => options.adapter!.parse({ locator: safeLocator, bytes, signal, maxBytes: store.config.maxSourceBytes }), store.config.timeoutMs, options.signal); }
    catch (e) { if (e instanceof KnowledgeError) throw e; throw new KnowledgeError('ADAPTER_FAILED', 'Host parser adapter failed'); }
    const parsed = normalizedSchema.safeParse(candidate);
    if (!parsed.success) throw new KnowledgeError('INVALID_INPUT', 'Host parser adapter returned invalid data');
    normalized = parsed.data;
  } else {
    if (!bytes) throw new KnowledgeError('CAPABILITY_UNAVAILABLE', 'Remote acquisition requires a host adapter');
    normalized = normalizeSource(bytes, extname(locator).toLowerCase());
  }
  if (options.signal?.aborted) throw new KnowledgeError('TIMEOUT', 'Ingestion cancelled');
  if (Buffer.byteLength(normalized.content) > store.config.maxSourceBytes) throw new KnowledgeError('INVALID_INPUT', 'Normalized source exceeds byte limit');
  assertSafeText(normalized.content);
  const snapshot = store.snapshot(), sourceId = 'src-' + hash(safeLocator).slice(0, 32), previous = snapshot.records.find(r => r.id === sourceId);
  const contentHash = hash(normalized.content);
  const unchanged = previous?.kind === 'source' && previous.payload.contentHash === contentHash && previous.payload.parser === normalized.parser && hash(previous.payload.metadata ?? null) === hash(normalized.metadata ?? null) && hash(previous.payload.repository ?? null) === hash(options.repository ?? null) && previous.status === 'active';
  const manifest = unchanged ? previous : seal({ ...recordBase(store.config.projectId, sourceId), revision: (previous?.revision ?? 0) + 1, kind: 'source', payload: { sourceType: normalized.sourceType, locator: safeLocator, ...(bytes ? { originalHash: hash(bytes) } : {}), contentHash, parser: normalized.parser, unitCount: normalized.unitCount, warnings: normalized.warnings, ...(normalized.metadata ? { metadata: normalized.metadata } : {}), ...(options.repository ? { repository: options.repository } : {}) } });
  const { versionHash: _, ...sourceRecord } = manifest;
  const proposal: SourceProposal = { schemaVersion: 1, projectId: store.config.projectId, idempotencyKey: 'ingest-' + hash({ sourceId, contentHash, sequence: snapshot.sequence }), expectedSequence: snapshot.sequence, sourceVersions: [manifest.versionHash], records: [sourceRecord], sources: { [contentHash]: normalized.content }, coverage: [{ sourceId, expectedUnits: normalized.unitCount, coveredUnits: normalized.unitCount, omittedUnits: 0 }] };
  const chunks = extractionChunks(manifest, normalized.content), selected: ExtractionChunk[] = [];
  const budget = options.maxPacketTokens ?? 2000;
  if (!Number.isInteger(budget) || budget < 1) throw new KnowledgeError('INVALID_INPUT', 'Invalid extraction packet budget');
  let used = 0;
  for (const chunk of chunks) { const cost = estimateTokens(JSON.stringify(chunk)); if (used + cost > budget) break; selected.push(chunk); used += cost; }
  return { schemaVersion: 1, manifest, chunks: selected, omittedChunks: chunks.length - selected.length, candidateSchema: 'knowledge-proposal-v1', proposal: unchanged ? null : proposal };
}

/** Git's own tracked-file list preserves ignore rules and revision identity. */
export async function ingestRepository(store: KnowledgeStore, root: string, options: IngestOptions = {}): Promise<{ revision: string; packets: IngestionPacket[]; excluded: number; proposal: SourceProposal | null }> {
  const dir = realpathSync(root);
  let files: string[], revision: string;
  try {
    files = execFileSync('git', ['-C', dir, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 5_000_000 }).split('\0').filter(Boolean);
    revision = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch { throw new KnowledgeError('INVALID_INPUT', 'Repository must have a readable Git revision'); }
  const packets: IngestionPacket[] = []; let excluded = 0, total = 0;
  if (files.length > 50) throw new KnowledgeError('INVALID_INPUT', 'Repository scope exceeds 50 tracked files; select a smaller repository subtree');
  for (const file of files) {
    const full = resolve(dir, file), rel = relative(dir, full);
    if (isAbsolute(rel) || rel.startsWith('..' + sep) || /(^|\/)(node_modules|dist|build|coverage|\.git)\//.test(file) || !existsSync(full)) { excluded++; continue; }
    total += lstatSync(full).size;
    if (total > store.config.maxSourceBytes) throw new KnowledgeError('INVALID_INPUT', 'Repository extraction exceeds byte budget; select a smaller tracked-file scope');
    try { packets.push(await ingestSource(store, full, { ...options, repository: { root: dir, revision, path: file } })); }
    catch (e) { if (e instanceof KnowledgeError && ['CAPABILITY_UNAVAILABLE', 'SECRET_REJECTED'].includes(e.code)) { excluded++; continue; } throw e; }
  }
  const candidates = packets.flatMap(p => p.proposal ? [p.proposal] : []), snapshot = store.snapshot();
  const proposal: SourceProposal | null = candidates.length ? { schemaVersion: 1, projectId: store.config.projectId, expectedSequence: snapshot.sequence, idempotencyKey: 'repo-' + hash(candidates), records: candidates.flatMap(c => c.records), sources: Object.assign({}, ...candidates.map(c => c.sources)) as Record<string, string>, sourceVersions: candidates.flatMap(c => c.sourceVersions), coverage: candidates.flatMap(c => c.coverage) } : null;
  // Share one disclosure budget across the repository, rather than multiplying it by file count.
  let remaining = options.maxPacketTokens ?? 2000;
  for (const packet of packets) {
    const selected: ExtractionChunk[] = [];
    for (const chunk of packet.chunks) { const cost = estimateTokens(JSON.stringify(chunk)); if (cost > remaining) break; selected.push(chunk); remaining -= cost; }
    packet.omittedChunks += packet.chunks.length - selected.length; packet.chunks = selected;
  }
  return { revision, packets, excluded, proposal };
}
