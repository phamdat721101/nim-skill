import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { redactSecretText } from '../security/secrets.js';
import { assertCitation, canonical, hash, KnowledgeError, proposalSchema, proposedRecordSchema, receiptSchema, seal, skillHeader, type CommitReceipt, type KnowledgeProposal, type KnowledgeRecord, type ProposedRecord, type ResolvedKnowledgeConfig } from './schema.js';
import { validateGraphRecords } from './validation.js';

export interface KnowledgeSnapshot { sequence: number; records: KnowledgeRecord[]; history: KnowledgeRecord[]; sources: Map<string, string>; receipts: CommitReceipt[]; recordReceipts: Map<string, string>; }
export interface CommitResult { committed: true; receipt: CommitReceipt; duplicate: boolean; warnings: string[]; }

/** Never follow links or accept user-controlled traversal inside the memory root. */
export function storePath(root: string, ...parts: string[]): string {
  const path = resolve(root, ...parts);
  const rel = relative(root, path);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw new KnowledgeError('INVALID_INPUT', 'Path escapes memory root');
  let current = resolve(root);
  for (const part of ['', ...rel.split(sep).filter(Boolean)]) {
    if (part) current = join(current, part);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new KnowledgeError('INVALID_INPUT', 'Symbolic links are not allowed in memory storage');
  }
  return path;
}
export function writeDurable(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, 'wx', 0o600);
  try { writeFileSync(fd, text, 'utf8'); fsyncSync(fd); } finally { closeSync(fd); }
}
function syncDir(path: string): boolean {
  let fd: number | undefined;
  try { fd = openSync(path, 'r'); fsyncSync(fd); return true; }
  catch (e) { if (['EINVAL', 'EPERM', 'ENOTSUP', 'EISDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return false; throw e; }
  finally { if (fd !== undefined) closeSync(fd); }
}
export function assertSafeText(text: string): void {
  const keysUnquoted = text.replace(/"([\w.-]+)"\s*:/g, '$1:');
  if (redactSecretText(text) !== text || redactSecretText(keysUnquoted) !== keysUnquoted) throw new KnowledgeError('SECRET_REJECTED', 'Secret-shaped content is not accepted');
}
function parseJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { throw new KnowledgeError('CORRUPT_STORE', 'Unreadable memory artifact'); }
}

export class KnowledgeStore {
  readonly root: string;
  constructor(readonly config: ResolvedKnowledgeConfig) {
    if (config.learning && config.learning.enabled && (!config.graph || !config.graph.enabled)) throw new KnowledgeError('INVALID_INPUT', 'Lesson learning requires graph memory');
    this.root = resolve(config.root);
  }
  path(...parts: string[]): string { return storePath(this.root, ...parts); }

  snapshot(atSequence?: number): KnowledgeSnapshot {
    const dir = this.path('transactions');
    const receipts: CommitReceipt[] = [], history: KnowledgeRecord[] = [], sources = new Map<string, string>(), current = new Map<string, KnowledgeRecord>(), recordReceipts = new Map<string, string>();
    if (atSequence !== undefined && (!Number.isInteger(atSequence) || atSequence < 0)) throw new KnowledgeError('INVALID_INPUT', 'Invalid snapshot sequence');
    const names = existsSync(dir) ? readdirSync(dir).sort() : [];
    try {
      for (const name of names) {
        if (!/^\d{12}-[a-f0-9]{64}$/.test(name)) throw new KnowledgeError('CORRUPT_STORE', 'Unknown transaction directory');
        const sequence = Number(name.slice(0, 12));
        if (atSequence !== undefined && sequence > atSequence) break;
        const rawReceipt = parseJson(this.path('transactions', name, 'receipt.json')) as { schemaVersion?: unknown };
        if (typeof rawReceipt?.schemaVersion === 'number' && Number.isInteger(rawReceipt.schemaVersion) && rawReceipt.schemaVersion > 2) throw new KnowledgeError('UNSUPPORTED_VERSION', 'Unsupported knowledge receipt version');
        const receipt = receiptSchema.parse(rawReceipt);
        if (receipt.validator !== `knowledge-v${receipt.schemaVersion}`) throw new KnowledgeError('CORRUPT_STORE', 'Receipt validator version mismatch');
        const { receiptHash, ...body } = receipt;
        if (hash(body) !== receiptHash || receipt.sequence !== receipts.length + 1 || receipt.sequence !== sequence || receipt.previousReceiptHash !== (receipts.at(-1)?.receiptHash ?? null) || name !== `${String(sequence).padStart(12, '0')}-${receipt.transactionId}`) throw new KnowledgeError('CORRUPT_STORE', 'Receipt chain mismatch');
        const raw = parseJson(this.path('transactions', name, 'records.json'));
        if (!Array.isArray(raw) || !raw.length || hash(raw) !== receipt.recordsHash) throw new KnowledgeError('CORRUPT_STORE', 'Record digest mismatch');
        for (const entry of raw) {
          const { versionHash, ...candidate } = entry as KnowledgeRecord;
          const record = proposedRecordSchema.parse(candidate);
          if (record.schemaVersion > receipt.schemaVersion) throw new KnowledgeError('CORRUPT_STORE', 'Record exceeds transaction schema version');
          if (hash(record) !== versionHash || record.projectId !== this.config.projectId || record.revision !== (current.get(record.id)?.revision ?? 0) + 1) throw new KnowledgeError('CORRUPT_STORE', 'Record version mismatch');
          const sealed = { ...record, versionHash };
          current.set(record.id, sealed); history.push(sealed); recordReceipts.set(versionHash, receiptHash);
        }
        for (const sourceHash of receipt.sourceHashes) {
          const content = readFileSync(this.path('transactions', name, 'sources', sourceHash + '.txt'), 'utf8');
          if (hash(content) !== sourceHash) throw new KnowledgeError('CORRUPT_STORE', 'Source digest mismatch');
          sources.set(sourceHash, content);
        }
        receipts.push(receipt);
      }
      if (atSequence !== undefined && atSequence > receipts.length) throw new KnowledgeError('NOT_FOUND', 'Snapshot sequence does not exist');
      for (const record of history) if (record.kind === 'source' && !sources.has(record.payload.contentHash)) throw new KnowledgeError('CORRUPT_STORE', 'Source snapshot missing');
    } catch (e) { if (e instanceof KnowledgeError) throw e; throw new KnowledgeError('CORRUPT_STORE', 'Invalid committed memory bundle'); }
    return { sequence: receipts.length, records: [...current.values()], history, sources, receipts, recordReceipts };
  }

  propose(input: unknown): { proposalId: string; proposal: KnowledgeProposal } {
    const proposal = this.parseProposal(input), proposalId = hash(proposal);
    this.validate(proposal, this.snapshot(), false);
    const file = this.path('proposals', proposalId + '.json');
    if (!existsSync(file)) writeDurable(file, canonical(proposal));
    return { proposalId, proposal };
  }

  readProposal(proposalId: string): KnowledgeProposal {
    if (!/^[a-f0-9]{64}$/.test(proposalId)) throw new KnowledgeError('INVALID_INPUT', 'Invalid proposal ID');
    const file = this.path('proposals', proposalId + '.json');
    if (!existsSync(file)) throw new KnowledgeError('NOT_FOUND', 'Proposal not found');
    const proposal = this.parseProposal(parseJson(file));
    if (hash(proposal) !== proposalId) throw new KnowledgeError('CORRUPT_STORE', 'Proposal digest mismatch');
    return proposal;
  }

  parseProposal(input: unknown): KnowledgeProposal {
    if (input && typeof input === 'object' && 'schemaVersion' in input && input.schemaVersion !== 1 && input.schemaVersion !== 2) throw new KnowledgeError('UNSUPPORTED_VERSION', 'Unsupported knowledge proposal version');
    const parsed = proposalSchema.safeParse(input);
    if (!parsed.success) throw new KnowledgeError('INVALID_INPUT', 'Invalid knowledge proposal schema');
    assertSafeText(canonical(parsed.data));
    if (parsed.data.projectId !== this.config.projectId || parsed.data.records.some(r => r.projectId !== this.config.projectId)) throw new KnowledgeError('INVALID_INPUT', 'Project namespace mismatch');
    if (parsed.data.schemaVersion === 2 && (!this.config.graph || !this.config.graph.enabled)) throw new KnowledgeError('CAPABILITY_UNAVAILABLE', 'Graph memory is disabled');
    if (parsed.data.records.some(r => r.kind === 'lesson' || r.kind === 'reuse-outcome') && (!this.config.learning || !this.config.learning.enabled)) throw new KnowledgeError('CAPABILITY_UNAVAILABLE', 'Lesson learning is disabled');
    return parsed.data;
  }

  private validate(proposal: KnowledgeProposal, snapshot: KnowledgeSnapshot, approved: boolean): void {
    if (snapshot.sequence !== proposal.expectedSequence) throw new KnowledgeError('CONFLICT', 'Proposal snapshot is stale');
    if (this.config.graph && this.config.graph.enabled || proposal.schemaVersion === 2) validateGraphRecords(proposal, snapshot, approved);
    const current = new Map(snapshot.records.map(r => [r.id, r]));
    const all = new Map([...snapshot.history, ...proposal.records.map(seal)].map(r => [r.versionHash, r]));
    const knownIds = new Set([...current.keys(), ...proposal.records.map(r => r.id)]);
    const seen = new Set<string>();
    for (const [digest, content] of Object.entries(proposal.sources)) {
      assertSafeText(content);
      if (hash(content) !== digest || Buffer.byteLength(content) > this.config.maxSourceBytes) throw new KnowledgeError('INVALID_INPUT', 'Invalid source snapshot');
    }
    for (const sourceVersion of proposal.sourceVersions) if (all.get(sourceVersion)?.kind !== 'source') throw new KnowledgeError('INVALID_CITATION', 'Unknown source version');
    for (const record of proposal.records) {
      if (seen.has(record.id) || record.revision !== (current.get(record.id)?.revision ?? 0) + 1) throw new KnowledgeError('CONFLICT', 'Duplicate or stale record revision');
      seen.add(record.id);
      const previous = current.get(record.id);
      if (previous && previous.kind !== record.kind) throw new KnowledgeError('INVALID_INPUT', 'Record kind cannot change');
      if (!approved && (record.approval || (record.status === 'active' && (record.kind === 'procedure' || (record.kind === 'fact' && record.payload.claimType !== 'observation'))))) throw new KnowledgeError('APPROVAL_REQUIRED', 'Explicit approval required for activation');
      if (record.kind === 'fact' && !record.provenance.length) throw new KnowledgeError('INVALID_CITATION', 'Facts require source citations');
      if (record.kind === 'source' && !(proposal.sources[record.payload.contentHash] ?? snapshot.sources.get(record.payload.contentHash))) throw new KnowledgeError('INVALID_INPUT', 'Source content missing');
      if (record.kind === 'source') {
        const text = proposal.sources[record.payload.contentHash] ?? snapshot.sources.get(record.payload.contentHash)!;
        let units = record.payload.unitCount;
        try {
          if (record.payload.parser === 'json-v1') { const parsed = JSON.parse(text); units = Array.isArray(parsed) ? parsed.length : 1; }
          if (record.payload.parser === 'csv-v1') { const parsed = JSON.parse(text) as { columns: string[]; rows: string[][] }; if (!Array.isArray(parsed.columns) || !Array.isArray(parsed.rows) || parsed.rows.some(r => !Array.isArray(r) || r.length !== parsed.columns.length)) throw Error('rows'); units = parsed.rows.length; }
          if (record.payload.parser === 'text-v1') units = text.split('\n').filter(l => l.trim()).length;
        } catch { throw new KnowledgeError('INVALID_INPUT', 'Structured source normalization is invalid'); }
        if (units !== record.payload.unitCount) throw new KnowledgeError('COVERAGE_INCOMPLETE', 'Source unit count does not match its normalized content');
        if (record.payload.metadata?.locations.some(l => l.endLine < l.startLine || l.endLine > text.split('\n').length || l.bbox && (l.bbox[2] < l.bbox[0] || l.bbox[3] < l.bbox[1]) || l.startMs !== undefined && l.endMs !== undefined && l.endMs < l.startMs)) throw new KnowledgeError('INVALID_INPUT', 'Source locations are invalid');
      }
      for (const citation of record.provenance) {
        const source = all.get(citation.sourceVersionHash);
        const content = proposal.sources[citation.contentHash] ?? snapshot.sources.get(citation.contentHash);
        if (!proposal.sourceVersions.includes(citation.sourceVersionHash)) throw new KnowledgeError('INVALID_CITATION', 'Citation source mismatch');
        assertCitation(citation, source, content);
      }
      if (record.kind === 'relationship' && (!knownIds.has(record.payload.from) || !knownIds.has(record.payload.to))) throw new KnowledgeError('INVALID_INPUT', 'Relationship target missing');
      if (record.kind === 'fact' && record.payload.conflictsWith.some(id => !knownIds.has(id))) throw new KnowledgeError('INVALID_INPUT', 'Conflict target missing');
      if (record.kind === 'procedure') {
        skillHeader(seal(record) as KnowledgeRecord & { kind: 'procedure' });
        const episodes = record.payload.episodeIds.map(id => proposal.records.find(r => r.id === id) ?? current.get(id));
        if (episodes.some(r => r?.kind !== 'episode') || record.payload.evidence.some(h => !snapshot.receipts.some(r => r.receiptHash === h))) throw new KnowledgeError('INVALID_INPUT', 'Procedure evidence missing');
        if (!episodes.some(e => e?.kind === 'episode' && e.payload.outcome === 'SUCCESS' && e.payload.verified && e.payload.verification?.checks.length && e.payload.verification.checks.every(c => c.pass) && 'versionHash' in e && record.payload.evidence.includes(snapshot.recordReceipts.get(String(e.versionHash)) ?? ''))) throw new KnowledgeError('INVALID_INPUT', 'Procedure requires a committed successful verification episode');
      }
      if (record.kind === 'episode' && (record.payload.verified && (!record.payload.verification?.checks.length || record.payload.verification.checks.some(c => !c.pass)) || record.payload.evidence.some(h => !snapshot.receipts.some(r => r.receiptHash === h)))) throw new KnowledgeError('INVALID_INPUT', 'Episode verification evidence is invalid');
    }
    const coverageIds = new Set<string>();
    for (const coverage of proposal.coverage) {
      const source = [...all.values()].find(r => r.id === coverage.sourceId && r.kind === 'source' && proposal.sourceVersions.includes(r.versionHash));
      if (coverageIds.has(coverage.sourceId) || source?.kind !== 'source' || coverage.expectedUnits !== source.payload.unitCount || coverage.coveredUnits !== coverage.expectedUnits || coverage.omittedUnits !== 0) throw new KnowledgeError('COVERAGE_INCOMPLETE', 'Required source coverage is incomplete');
      coverageIds.add(coverage.sourceId);
    }
    for (const version of proposal.sourceVersions) if (!coverageIds.has(all.get(version)!.id)) throw new KnowledgeError('COVERAGE_INCOMPLETE', 'Source coverage report missing');
  }

  commit(input: unknown): CommitResult { return this.commitInternal(input, false); }

  private commitInternal(input: unknown, approved: boolean): CommitResult {
    const proposal = this.parseProposal(input), proposalHash = hash(proposal);
    const lock = this.path('.write-lock');
    mkdirSync(this.root, { recursive: true });
    // Publish a fully flushed owner file atomically. A kill before link leaves only staging;
    // a kill after link always leaves enough ownership information for safe recovery.
    const owner = this.path('staging', 'lock-' + randomUUID() + '.json');
    writeDurable(owner, canonical({ pid: process.pid, host: hostname(), nonce: randomUUID() }));
    try { linkSync(owner, lock); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new KnowledgeError('LOCKED', 'Memory writer lock is held'); throw e; }
    finally { rmSync(owner, { force: true }); }
    let staging: string | undefined;
    try {
      const snapshot = this.snapshot();
      const duplicate = snapshot.receipts.find(r => r.idempotencyKey === proposal.idempotencyKey);
      if (duplicate) {
        if (duplicate.proposalHash !== proposalHash) throw new KnowledgeError('CONFLICT', 'Idempotency key already used for different content');
        return { committed: true, receipt: duplicate, duplicate: true, warnings: [] };
      }
      this.validate(proposal, snapshot, approved);
      const sequence = snapshot.sequence + 1, transactionId = hash({ sequence, proposalHash, projectId: proposal.projectId });
      const records = proposal.records.map(seal);
      const body = { schemaVersion: proposal.schemaVersion, sequence, transactionId, previousReceiptHash: snapshot.receipts.at(-1)?.receiptHash ?? null, proposalHash, idempotencyKey: proposal.idempotencyKey, recordsHash: hash(records), sourceHashes: Object.keys(proposal.sources).sort(), validator: proposal.schemaVersion === 2 ? 'knowledge-v2' as const : 'knowledge-v1' as const, checks: ['schema', 'namespace', 'revision', 'citations', 'coverage', 'promotion'], createdAt: new Date().toISOString() };
      const receipt = receiptSchema.parse({ ...body, receiptHash: hash(body) });
      const stagingId = randomUUID();
      staging = this.path('staging', stagingId);
      mkdirSync(staging, { recursive: true });
      writeDurable(this.path('staging', stagingId, 'records.json'), canonical(records));
      for (const [digest, content] of Object.entries(proposal.sources)) writeDurable(this.path('staging', stagingId, 'sources', digest + '.txt'), content);
      writeDurable(this.path('staging', stagingId, 'receipt.json'), canonical(receipt));
      const warnings: string[] = [];
      if (receipt.sourceHashes.length && !syncDir(this.path('staging', stagingId, 'sources'))) warnings.push('Directory flush unsupported');
      if (!syncDir(staging)) warnings.push('Directory flush unsupported');
      mkdirSync(this.path('transactions'), { recursive: true });
      renameSync(staging, this.path('transactions', `${String(sequence).padStart(12, '0')}-${transactionId}`));
      staging = undefined;
      // Publication has succeeded. A directory flush failure must not invite an unsafe retry.
      try { if (!syncDir(this.path('transactions'))) warnings.push('Directory flush unsupported'); } catch { warnings.push('Committed; directory flush failed'); }
      return { committed: true, receipt, duplicate: false, warnings };
    } finally {
      try { if (staging && existsSync(staging)) rmSync(staging, { recursive: true, force: true }); }
      finally { rmSync(lock, { recursive: true, force: true }); }
    }
  }

  approve(recordId: string, actor: string, reason: string): CommitResult {
    if (!actor.trim() || !reason.trim()) throw new KnowledgeError('INVALID_INPUT', 'Approval actor and reason are required');
    const snapshot = this.snapshot(), record = snapshot.records.find(r => r.id === recordId);
    if (!record) throw new KnowledgeError('NOT_FOUND', 'Record not found');
    if (record.status === 'retracted' || record.status === 'superseded') throw new KnowledgeError('INVALID_INPUT', 'Cannot approve an inactive record');
    const { versionHash: _, ...previous } = record;
    const updated: ProposedRecord = { ...previous, revision: record.revision + 1, status: 'active', approval: { actor, reason, at: new Date().toISOString() } };
    return this.commitInternal({ schemaVersion: record.schemaVersion, projectId: this.config.projectId, idempotencyKey: 'approval-' + hash(updated), expectedSequence: snapshot.sequence, sourceVersions: [...new Set(record.provenance.map(c => c.sourceVersionHash))], records: [updated], sources: {}, coverage: record.provenance.filter((c, i, a) => a.findIndex(x => x.sourceId === c.sourceId) === i).map(c => { const source = snapshot.history.find(r => r.versionHash === c.sourceVersionHash)!; const count = source.kind === 'source' ? source.payload.unitCount : 0; return { sourceId: c.sourceId, expectedUnits: count, coveredUnits: count, omittedUnits: 0 }; }) }, true);
  }

  recover(): { sequence: number; abandonedStaging: string[]; lockReleased: boolean } {
    const snapshot = this.snapshot();
    const lock = this.path('.write-lock');
    let lockReleased = false;
    if (existsSync(lock)) {
      const ownerPath = lstatSync(lock).isDirectory() ? this.path('.write-lock', 'owner.json') : lock;
      if (!existsSync(ownerPath)) throw new KnowledgeError('LOCKED', 'Legacy lock has no owner; confirm writer shutdown before manual cleanup');
      const owner = parseJson(ownerPath) as { pid?: number; host?: string };
      if (owner.host !== hostname() || !Number.isSafeInteger(owner.pid) || owner.pid! <= 0) throw new KnowledgeError('LOCKED', 'Lock owner cannot be safely established');
      try { process.kill(owner.pid!, 0); throw new KnowledgeError('LOCKED', 'Writer is still alive'); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e; }
      rmSync(lock, { recursive: true }); lockReleased = true;
    }
    const staging = this.path('staging');
    return { sequence: snapshot.sequence, abandonedStaging: existsSync(staging) ? readdirSync(staging) : [], lockReleased };
  }
}
