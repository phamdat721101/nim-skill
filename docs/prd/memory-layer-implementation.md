# File-backed memory: interfaces and implementation

This document implements the reviewed replacement for `docs/memory-layer.md`.
The original design's SQL requirements and universal savings/cache claims are not retained.

## Architecture and ownership

`src/knowledge/` owns durable knowledge. `ctx.memory` continues to own the existing
best-effort verification cache, priors, and external workflow sessions. Enable the new
helper with `harness.knowledge: { root: '.nim-memory', projectId: 'project' }`.
Construction and disabled configuration perform no new knowledge I/O.

```
local file / explicit host adapter
  -> normalized content + metadata + bounded extraction packet
  -> host-proposed records + source coverage
  -> schema / citation / revision / promotion checks
  -> immutable transaction bundle + hash-linked receipt
  -> canonical snapshot -> lexical/vector cache -> bounded headers -> hydration
  -> stable-prefix context + dynamic XML evidence
  -> host/harness episodes -> reflection packet -> provisional synthesis / skill draft
```

### Files

- `transactions/<12-digit-sequence>-<transaction-hash>/records.json`: immutable record versions.
- The same bundle holds `sources/<content-hash>.txt` and `receipt.json`.
- `proposals/<proposal-hash>.json`: validated candidates, not active knowledge.
- `staging/`: unpublished writes and prepared owner files; never part of a snapshot.
- `.write-lock`: atomically linked, fully written owner metadata (PID, host, nonce).
- `index/`: disposable lexical tokens with integrity hashes and optional model/dimension-specific vectors.
- `wiki/`, `memory.md`, `skills/`: derived views. Load skills through the canonical helper.
- `jobs/`: resumable trajectory/synthesis proposal references.

Local source snapshots are normalized text. Original bytes are hashed, not silently
copied into the store. Source paths/URLs are sanitized; credential files are excluded.

## Input and output contracts

The authoritative Zod schemas are in `src/knowledge/schema.ts`. Run `npm run schema:memory`
to regenerate the published draft-07 config, record, proposal, and receipt JSON schemas.

Every record has schemaVersion=1, stable ID, projectId, increasing revision, status,
createdAt, origin, provenance, and a content-derived versionHash once committed.
Kinds are source, fact, episode, procedure, and relationship. Statuses are draft,
provisional, active, superseded, and retracted. Existing record kinds cannot change.

Source records separate content hashes from metadata (confidence, line/page/time/bounding
box mappings). Git sources retain repository root, HEAD revision, tracked path, and the
actual working-file hash. HEAD alone is not claimed to identify dirty working contents.

Fact records contain statement, entities, observation/inference/preference type, and
conflict references. Source-grounded observations may be active; interpretations stay
provisional until approved. All fact revisions need citations.

Episode records contain session/task/turn identity, action, tool, outcome, bounded
observations, evidence references, and optional harness/host verification checks.
`verified: true` requires non-empty passing checks. The host is responsible for authentic
reporting of its checks; a local caller is not a cryptographic attestation authority.

Procedures contain name/description/triggers, parameters, steps, preconditions, expected
outputs, failure handling, originating episodes, and verification receipts. Headers must
fit 70 estimated tokens. Active procedures require explicit owner approval and a committed
successful verified episode whose receipt appears in the evidence list.

Relationships explicitly connect existing record IDs with supports, contradicts,
supersedes, or related edges. Traversal is cycle-safe and capped at depth three.

### Citations

Each citation names source ID, exact source-version hash, normalized-content hash,
one-based inclusive line range, and SHA-256 of the exact joined quote. Optional page,
bounding box, or media-time metadata must match the source's recorded location mapping.
One shared validator grounds both committed proposals and isolated research summaries.

### Proposals and commits

`KnowledgeProposal` contains schemaVersion, projectId, idempotencyKey, expectedSequence,
sourceVersions, proposed records, new source snapshots keyed by hash, and coverage entries
of sourceId/expectedUnits/coveredUnits/omittedUnits. Each referenced source needs complete
declared coverage. Built-in parser counts are independently checked against normalized
JSON arrays, CSV rows, or non-empty text lines. Counts do not establish semantic completeness.

The writer validates under an exclusive lock, writes and flushes staging, and atomically
renames the complete bundle. Receipts hash record bytes and source hashes and chain to
the previous receipt. A repeated exact proposal returns its original receipt. A reused
idempotency key with different content fails. Stale snapshots/revisions fail explicitly.

Readers verify receipt/record/source hashes and contiguous sequence/revision history.
They may pin a previous sequence. An incomplete staging directory is ignored. Recovery
may release an owned lock only when the same-host PID is known to be dead. Unknown legacy
lock ownership requires explicit operator investigation rather than unsafe lock stealing.

`commit` returns committed=true, receipt, duplicate, and warnings. Failed derived-view
rebuild or post-publication directory flush produces a committed warning, not an ambiguous
failure inviting a second write. Failed pre-publication writes do not become visible.

## CLI and library usage

```bash
nim-skill memory --project-id demo ingest notes.md
nim-skill memory --project-id demo commit --proposal <source-proposal-id>
nim-skill memory --project-id demo propose --input candidate.json
nim-skill memory --project-id demo commit --proposal <knowledge-proposal-id>
nim-skill memory --project-id demo query "refresh token policy"
nim-skill memory --project-id demo hydrate <hit-id> --format xml
nim-skill memory --project-id demo reflect --session <session-id>
nim-skill memory --project-id demo consolidate --session <session-id> --input corrections.json
nim-skill memory --project-id demo consolidate --session <session-id>
nim-skill memory --project-id demo approve <skill-id> --actor owner --reason "Reviewed trajectory"
nim-skill memory --project-id demo skill load <skill-id>
```

Other commands: graph, record-episode, research, handoff, import, rebuild, recover, and
skill headers. JSON stdout uses `{schemaVersion:1,ok:true,data:...}`; typed errors use
`{schemaVersion:1,ok:false,error:{code,message}}` and a nonzero status. XML is an explicit
query/hydrate format. The source CLI still uses the existing nim-skill binary.

`ingest --repository` returns one batch proposal, Git identity, and bounded per-file
packets. At most 50 tracked files and maxSourceBytes total are accepted per selected
repository/subtree. Commit the batch once. Local text/code/transcripts, Markdown, JSON,
JSONL, and CSV have deterministic parsers. Other formats require a host SourceAdapter.

`createKnowledgeHelper(config)` provides ingest, ingestRepository, propose, commit,
commitProposal, approve, query, hydrate, traverse, context, research, handoff,
recordEpisode, reflect, consolidate, importLog, importEdit, rebuild, recover, skillHeaders,
and loadSkill. See its exported TypeScript declaration for concrete signatures.

SourceAdapter receives locator, optional bytes, AbortSignal, and maxBytes; it returns
normalized content, sourceType, parser identity, unitCount, warnings, and optional metadata.
The core checks shape/deadline/content bounds. Remote acquisition requires HTTPS, explicit
network enablement and host allowlisting; adapters must also pin destination addresses and
reject redirects. No provider package or arbitrary executable plugin loading is bundled.

EmbeddingAdapter supplies model/version identity, dimensions, optional remote=true, and
an embed function. File vectors are keyed by content hash and model/dimension identity.
Cosine ranking merges with BM25 using RRF constant 60. Missing/incompatible/timed-out
embeddings fall back to BM25 with a warning. Default recall is fully local BM25.

## Retrieval, context and lifecycle

Queries select one project/committed snapshot, default topK=5 and 2,000 estimated-token
payload budget. Draft, superseded, and retracted records are excluded. Provisional facts
require explicit inclusion. Hits contain record/chunk identity, status, bounded summary,
citations and conflict references. Hydration accepts at most ten IDs, preserving complete
citations and reporting omitted IDs. XML escapes source text and accounts for wrapper cost.

Contradictions are included when possible. If result count/budget hides contradictory
records, the result warns the caller before interpretation. No rank score claims truth.

MemoryContextSession freezes caller-provided rules/pinned state and approved skill headers
at its initial snapshot. Only dynamic blocks append afterwards. It reuses the existing
CacheHelper to order static/dynamic blocks. Stable bytes do not prove provider cache hits;
actual usage remains provider-reported.

HostCapabilities optionally supplies countTokens, isolated research, checkpoint, and restart.
Research responses contain claims/evidence/exactCitations and must fit 500 tokens; oversized
responses are rejected for revision. Handoff triggers at min(150k, 75% known host context).
The existing workspace session stream is authoritative. Compare only the latest state,
so A -> B -> A appends a new resumable state while an immediate retry does not duplicate it.

With captureEpisodes enabled, runHarnessed records its own final execution/verification
outcome. Arbitrary host tools require explicit record-episode events; invisible host turns
are never inferred. A cached verification without concrete checks is not skillification proof.

Reflection emits a bounded packet for host synthesis. Submitted consolidated corrections
remain provisional and pass the same citation/coverage gate. Deterministic procedure drafting
requires five consecutive successful same-task episodes and final verification. It writes
a resumable proposal checkpoint; unrelated writes refresh an uncommitted proposal's sequence.
Neither path activates instructions or edits AGENTS.md. Legacy logs import as sources;
edited Markdown imports as a provisional proposal with its own immutable source evidence.

## Verification and limitations

Unit/integration suites cover source coverage, exact citations/locations, activation,
idempotency, revision conflicts, receipt corruption, killed writers, lock ownership,
cache rebuild, symlink exclusion, budgets, host fallback, A -> B -> A handoffs,
consolidation resume, and a complete CLI flow. The System Map names five executable edges.

`npm run smoke:memory` runs the real CLI flow and fixed synthetic 50-document evaluation.
The evaluation includes identifiers, paraphrases, contradictions, a historical failure,
and an approved procedure. It gates complete required-fact coverage, valid citations,
identifier recall=1 and answer-source recall@5>=0.9. Latency and token counts are measured,
not universal thresholds. Raw-corpus versus query-payload size is a narrow disclosure
comparison, not a provider-billing or model-quality claim. Token counts are approximate.

Packaging verification builds the existing npm package, extracts its tarball into a
temporary directory, and runs the same CLI E2E through the extracted bin. Optional providers
are tested through deterministic host adapters; no live OCR/transcription/model service
or external production deployment is claimed.

### Local verification evidence (2026-10-17)

- Full regression run: 616 tests across 65 files passed. The subsequent published-schema
  consistency test and the nine store tests passed after the final schema/hash-order correction.
- Extracted npm tarball: all three CLI E2E cases passed using its compiled binary and
  the already installed declared dependencies. Package integrity and raw output are in
  `.nim/deliver/memory-package.json` and `memory-package.log`.
- The expanded synthetic 50-document corpus had 23 labeled queries, recall@5=1.0,
  exact-identifier recall=1.0, mean payload=649.83 estimated tokens, and p95=207.21ms
  during the full parallel regression run. See `.nim/deliver/memory-benchmark.json`.
  These measurements are fixture-specific and include load from other tests.
- AS-SCP compiled nine real dependencies after exact-file AST validation. Both the
  compiler and strict enforcer rejected invented dependencies without publishing artifacts.
- Gstack checklist specialist review found canonical-path exclusion, document-location
  grounding, lock-publication, cached-token integrity, repository batching, stale
  consolidation, handoff recurrence, and evaluation-coverage issues. All were addressed
  with regression coverage; both reviewers rechecked and found no remaining blockers
  in those areas. This was an in-host review, not an outside-model certification.

The System Map's five proof commands and delivery pre/post checks retain their local
reports under `.nim/deliver/`. No production rollout or external client acceptance is claimed.
