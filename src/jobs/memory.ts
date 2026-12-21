/**
 * src/jobs/memory.ts — nim-harness ↔ knowledge memory bridge (PRD 31 R1, A7/A14/A21).
 *   job attempt end  → episode {sessionId=taskId=batchId, turnId=<job>.<attempt>, action=jobId}
 *   FAILED … PASSED  → cited, PROVISIONAL v2 lesson (episodeRefs=fail, verificationRefs=pass)
 *                      + pinned v2 `related` edge fail-episode → lesson (1-hop retrievable)
 *   consolidate      → existing consolidateMemory (≥5 verified successes) → draft SKILL.md
 * Every write goes through one serialized writer with bounded LOCKED/CONFLICT retry.
 * Nothing is ever approved here; procedures and rules still require `memory approve`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createKnowledgeHelper, hash, recordBase, KnowledgeError, type KnowledgeConfig, type ProposedRecord } from '../knowledge/index.js';
import { stripSecretValues } from '../security/secrets.js';
import type { JobSpec, JobState } from './schema.js';

type Helper = ReturnType<typeof createKnowledgeHelper>;
type EpisodeRecord = Extract<ReturnType<Helper['store']['snapshot']>['records'][number], { kind: 'episode' }>;

const OUTCOME: Record<string, 'SUCCESS' | 'FAILURE' | 'TIMEOUT' | 'CANCELLED'> = { PASSED: 'SUCCESS', FAILED: 'FAILURE', REFUSED: 'FAILURE', BLOCKED: 'CANCELLED', CANCELLED: 'CANCELLED' };
const ERROR_CODE = /\b(?:[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}|TS\d{4}|E[A-Z]{3,})\b/g;

async function withRetry<T>(fn: () => T | Promise<T>, attempts = 5): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) {
      if (!(e instanceof KnowledgeError) || !['LOCKED', 'CONFLICT'].includes(e.code) || i >= attempts - 1) throw e;
      await new Promise((r) => setTimeout(r, 50 * (i + 1)));
    }
  }
}

export interface JobMemory { readonly enabled: true; onJobEnd(state: JobState, spec: JobSpec): Promise<void>; consolidate(batchId: string): Promise<{ status: string; proposalId?: string; committed: boolean }>; helper: Helper }

/** Build the bridge from `harness.knowledge` config; null when knowledge memory is not configured. */
export function createJobMemory(root: string, knowledge: KnowledgeConfig | false | undefined, evidenceDir: string): JobMemory | null {
  if (!knowledge) return null;
  const cfg = { ...knowledge, root: resolve(root, knowledge.root ?? '.nim-memory') };
  const h = createKnowledgeHelper(cfg);
  const lessonsOn = Boolean(cfg.graph) && Boolean(cfg.learning);
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const p = chain.then(fn, fn); chain = p.catch(() => undefined); return p; };

  const episodeFor = (s: JobState): EpisodeRecord | undefined => h.store.snapshot().records.find((r): r is EpisodeRecord => r.kind === 'episode' && r.payload.sessionId === s.batchId && r.payload.turnId === `${s.jobId}.${s.attempt}`);

  async function proposeLesson(fail: EpisodeRecord, pass: EpisodeRecord, passReceipt: string, spec: JobSpec): Promise<void> {
    const lessonId = 'lesson-' + spec.id.replace(/_/g, '-');
    if (h.store.snapshot().records.some((r) => r.id === lessonId)) return;
    // Ground the lesson in an ingested, cited copy of the failure evidence.
    mkdirSync(evidenceDir, { recursive: true });
    const text = stripSecretValues(`# ${spec.id} failure evidence\n\n${fail.payload.observations || '(no output)'}`).trimEnd();
    const file = join(evidenceDir, `${fail.id}.md`);
    writeFileSync(file, text, { mode: 0o600 });
    const packet = await h.ingest(file);
    if (packet.proposal) await withRetry(() => h.commit(packet.proposal!));
    const lines = text.split('\n').length;
    const citation = { sourceId: packet.manifest.id, sourceVersionHash: packet.manifest.versionHash, contentHash: hash(text), startLine: 1, endLine: lines, quoteHash: hash(text) };
    const firstError = fail.payload.observations.split('\n').find((l) => /error|fail|exception/i.test(l)) ?? fail.payload.observations.split('\n')[0] ?? '';
    const codes = [...new Set(fail.payload.observations.match(ERROR_CODE) ?? [])].slice(0, 5);
    const ref = (r: { id: string; versionHash: string }) => ({ id: r.id, versionHash: r.versionHash });
    const lesson: ProposedRecord = {
      ...recordBase(cfg.projectId ?? 'default', lessonId, 'nim-harness'), schemaVersion: 2, kind: 'lesson', status: 'provisional', provenance: [citation],
      origin: { actor: 'nim-harness', producer: 'nim-skill', recipe: 'harness-fail-pass-v1' },
      payload: {
        statement: `Job ${spec.id} failed then passed after a change. Failure signal: ${firstError.slice(0, 300) || 'non-zero exit'}`.slice(0, 2000),
        claimType: 'observation', failureClass: 'job-failure',
        trigger: { tool: 'harness', action: spec.id, identifiers: [spec.id], errorCodes: codes, pathGlobs: spec.allowedPaths.slice(0, 20) },
        scope: { projectId: cfg.projectId ?? 'default', stack: [], versionConstraints: [] }, preconditions: [], counterexamples: [],
        episodeRefs: [ref(fail)], verificationRefs: [{ episode: ref(pass), receiptHash: passReceipt }],
      },
    } as ProposedRecord;
    const lessonHash = hash(lesson);
    const edge: ProposedRecord = {
      ...recordBase(cfg.projectId ?? 'default', 'rel-' + lessonId, 'nim-harness'), schemaVersion: 2, kind: 'relationship', status: 'provisional', provenance: [citation],
      origin: { actor: 'nim-harness', producer: 'nim-skill', recipe: 'harness-fail-pass-v1' },
      payload: { from: fail.id, to: lessonId, relation: 'related', fromVersionHash: fail.versionHash, toVersionHash: lessonHash },
    } as ProposedRecord;
    await withRetry(() => {
      const snap = h.store.snapshot();
      const source = snap.history.find((r) => r.versionHash === citation.sourceVersionHash)!;
      const units = source.kind === 'source' ? source.payload.unitCount : 0;
      return h.commit({ schemaVersion: 2, projectId: cfg.projectId ?? 'default', expectedSequence: snap.sequence, idempotencyKey: 'harness-lesson-' + hash([fail.versionHash, pass.versionHash]), sourceVersions: [citation.sourceVersionHash], records: [lesson, edge], sources: {}, coverage: [{ sourceId: citation.sourceId, expectedUnits: units, coveredUnits: units, omittedUnits: 0 }] });
    });
  }

  return {
    enabled: true, helper: h,
    onJobEnd: (state, spec) => serial(async () => {
      const outcome = state.errorClass === 'timeout' ? 'TIMEOUT' : OUTCOME[state.status];
      if (!outcome) return;
      const observations = stripSecretValues([state.reason, ...state.tail].filter(Boolean).join('\n')).slice(0, 8000);
      const result = await withRetry(() => h.recordEpisode({
        sessionId: state.batchId, taskId: state.batchId, turnId: `${state.jobId}.${state.attempt}`, action: state.jobId, tool: 'harness', outcome, observations,
        evidence: [], verified: outcome === 'SUCCESS',
        ...(outcome === 'SUCCESS' ? { verification: { source: 'harness' as const, checks: [{ strategy: 'exit-code', pass: true }] } } : {}),
      }));
      if (outcome !== 'SUCCESS' || !lessonsOn) return;
      const pass = episodeFor(state);
      const fail = h.store.snapshot().records.filter((r): r is EpisodeRecord => r.kind === 'episode' && r.payload.action === state.jobId && r.payload.outcome !== 'SUCCESS' && r.payload.outcome !== 'CANCELLED').at(-1);
      if (pass && fail) await proposeLesson(fail, pass, result.receipt.receiptHash, spec);
    }),
    consolidate: (batchId) => serial(async () => {
      const r = h.consolidate(batchId);
      if (r.status !== 'DRAFTED' || !r.proposalId) return { status: r.status, committed: false };
      const proposal = h.store.readProposal(r.proposalId);
      const already = h.store.snapshot().receipts.some((x) => x.proposalHash === hash(proposal));
      if (!already) await withRetry(() => h.commitProposal(r.proposalId!));
      return { status: r.status, proposalId: r.proposalId, committed: true };
    }),
  };
}
