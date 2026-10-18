import { hash, KnowledgeError, type KnowledgeProposal, type KnowledgeRecord, type RecordRef } from './schema.js';
import type { KnowledgeSnapshot } from './store.js';

/** Resolve exact committed evidence; a hash found on an unrelated record is insufficient. */
export function resolveReference(snapshot: KnowledgeSnapshot, ref: RecordRef): KnowledgeRecord {
  const record = snapshot.history.find(r => r.id === ref.id && r.versionHash === ref.versionHash);
  if (!record) throw new KnowledgeError('INVALID_INPUT', 'Record version is not visible in this project snapshot');
  return record;
}

export function validateGraphRecords(proposal: KnowledgeProposal, snapshot: KnowledgeSnapshot, approved: boolean): void {
  if (proposal.schemaVersion === 1 && proposal.records.some(r => r.schemaVersion !== 1)) throw new KnowledgeError('INVALID_INPUT', 'Version 2 records require a version 2 proposal');
  const records = new Map(snapshot.records.map(r => [r.id, r]));
  for (const r of proposal.records) records.set(r.id, { ...r, versionHash: hash(r) });
  for (const record of proposal.records) {
    if (record.kind === 'relationship' && record.schemaVersion === 2) {
      for (const [id, versionHash] of [[record.payload.from, record.payload.fromVersionHash], [record.payload.to, record.payload.toVersionHash]]) {
        if (!snapshot.history.some(r => r.id === id && r.versionHash === versionHash) && records.get(id!)?.versionHash !== versionHash) throw new KnowledgeError('INVALID_INPUT', 'Pinned relationship version is missing');
      }
    }
    if (record.kind !== 'lesson' && record.kind !== 'reuse-outcome') continue;
    if (record.kind === 'lesson') {
      const p = record.payload, t = p.trigger;
      if (!record.provenance.length) throw new KnowledgeError('INVALID_CITATION', 'Lessons require source citations');
      if (p.scope.projectId !== record.projectId || !(t.tool || t.action || t.identifiers.length || t.errorCodes.length || t.pathGlobs.length)) throw new KnowledgeError('INVALID_INPUT', 'Lesson scope or trigger is invalid');
      if (!approved && record.status === 'active' && p.claimType !== 'observation') throw new KnowledgeError('APPROVAL_REQUIRED', 'Inference lessons require owner approval');
      for (const ref of p.episodeRefs) if (resolveReference(snapshot, ref).kind !== 'episode') throw new KnowledgeError('INVALID_INPUT', 'Lesson episode reference is not an episode');
      for (const ref of p.counterexamples) resolveReference(snapshot, ref);
    } else {
      if (resolveReference(snapshot, record.payload.lesson).kind !== 'lesson' || resolveReference(snapshot, record.payload.episode).kind !== 'episode') throw new KnowledgeError('INVALID_INPUT', 'Reuse outcome references have incorrect kinds');
    }
    for (const ref of record.payload.verificationRefs) {
      const episode = resolveReference(snapshot, ref.episode);
      if (episode.kind !== 'episode' || episode.payload.outcome !== 'SUCCESS' || !episode.payload.verified || !episode.payload.verification?.checks.length || !episode.payload.verification.checks.every(c => c.pass) || snapshot.recordReceipts.get(episode.versionHash) !== ref.receiptHash) throw new KnowledgeError('INVALID_INPUT', 'Verification reference is not committed successful evidence');
    }
  }
  // Supersession is acyclic; ordinary support/related cycles remain valid graph data.
  const indegree = new Map<string, number>(), outgoing = new Map<string, string[]>();
  for (const r of records.values()) if (r.kind === 'relationship' && r.status === 'active' && r.payload.relation === 'supersedes') {
    const { from, to } = r.payload;
    indegree.set(from, indegree.get(from) ?? 0); indegree.set(to, (indegree.get(to) ?? 0) + 1);
    outgoing.set(from, [...(outgoing.get(from) ?? []), to]);
  }
  const queue = [...indegree.keys()].filter(id => indegree.get(id) === 0); let removed = 0;
  for (let i = 0; i < queue.length; i++) {
    removed++;
    for (const to of outgoing.get(queue[i]!) ?? []) { indegree.set(to, indegree.get(to)! - 1); if (!indegree.get(to)) queue.push(to); }
  }
  if (removed !== indegree.size) throw new KnowledgeError('INVALID_INPUT', 'Supersession cycle is not allowed');
}
