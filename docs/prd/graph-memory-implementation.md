# Graph memory and evidence-based improvement — implementation specification

Status: full extension scope confirmed by the owner on 2026-10-18. Implementation
specification and local runtime implementation. Build, 639 regression tests, seven extracted-package CLI E2E tests and all five delivery seams pass locally.

## Purpose and evidence boundary

Enable an agent to store working evidence, explain why an earlier attempt failed,
retrieve an applicable lesson before repeating it, and measure whether reuse helps.
Improvement means verified changes in task outcomes, not an agent declaring itself smarter.

The requested `docs/graph-memory.md` identifies itself at lines 1–8 as a
`flashloan-skill` Arbitrum analytics PRD. It supplies no graph-memory requirement.
Preserve it. This draft derives its proposed behavior from the owner's current
request, `docs/memory-layer.md`, and the implemented contracts below. It does not
claim that the misplaced document was reviewed as a graph-memory design.

Evidence baseline:

| Evidence | Established behavior / implication |
| --- | --- |
| `docs/prd/memory-layer-implementation.md` | Existing reviewed file-backed design supersedes the earlier SQL and universal cache-savings proposals. |
| `src/knowledge/schema.ts` | Versioned source, fact, episode, procedure and relationship records; exact immutable citations; strict schemas. |
| `src/knowledge/store.ts` | Canonical transactions, receipt chain, writer lock, revision/idempotency validation. Extend this authority. |
| `src/knowledge/retrieval.ts:132` | `traverseMemory` uses latest snapshot, returns full active targets, depth ≤3; no output/node/edge budget or path envelope. |
| `src/knowledge/lifecycle.ts:38` | Consolidation proposes provisional synthesis or drafts a procedure after five same-task successful steps with final verification. |
| `src/knowledge/context.ts:39` | Frozen prefix and snapshot identity; dynamic evidence appended separately. |
| `src/harness/runtime.ts:165` | Verification cache can return no checks; this is insufficient evidence for promoting a procedure. |
| `src/search/cli.ts:410` | AS-SCP hydration resolves symbol IDs; file IDs from overview currently do not resolve in this path. Use symbol hydration or explicit bounded file reads. |

These are code observations. The owner confirmed coverage of the full extension
after the initial draft. This specification does not approve extracted procedures,
change project rules, or establish requirements from the misplaced source document.

## Solution and scope

Use an evidence graph over the existing canonical file-backed records. A graph is
records plus explicit typed relationships and a rebuildable adjacency projection.
It is not an additional authoritative database. Keep `ctx.memory` as the best-effort
verification cache; expose durable operations through `ctx.knowledge` under
`harness.knowledge`. Do not repurpose the AS-SCP code dependency graph as factual memory.

```text
local source / explicit host adapter
  -> ingest source proposal -> inspect -> validate -> commit immutable source
  -> host proposes cited facts / lesson candidates / edges
  -> schema + citation + evidence + revision + approval checks
  -> atomic canonical transaction + receipt
  -> disposable lexical + adjacency projections

task intent + proposed action + explicit project/snapshot
  -> BM25 overview -> bounded graph expansion -> hydrate cited slices
  -> applicability check -> advisory evidence / approved procedure
  -> guarded execution -> strict verification -> episode + reuse outcome
  -> reflection -> provisional lesson proposal -> owner approval where procedural
```

No new required runtime dependency, external graph server, implicit embedding call,
background daemon, generated instruction execution, or automatic AGENTS.md rewrite.
Optional host synthesis, remote sources and embeddings remain explicit capabilities.
Missing capabilities return typed errors or `HANDOFF_REQUIRED`.

## Compatibility and configuration

Add `harness.knowledge.graph` and `harness.knowledge.learning`, default false.
Absence/false preserves existing helper behavior and performs no new graph/learning
writes; all harness layers disabled preserves bare execution. Existing records and
legacy `traverse(origin, relation, depth)` remain readable and unchanged. Introduce
`graphQuery()` and `recallLessons()` as additive methods rather than silently changing
the legacy traversal return type or automatically injecting instructions.

Proposed configuration, rejected by today's strict schema until implemented:

```json
{
  "harness": {
    "knowledge": {
      "root": ".nim-memory",
      "projectId": "nim-skill",
      "captureEpisodes": true,
      "graph": { "enabled": true, "maxDepth": 2, "maxNodes": 40, "maxEdges": 80, "budget": 2000 },
      "learning": { "enabled": true, "mode": "advisory", "topK": 5, "budget": 1500 }
    }
  }
}
```

Graph hard limits: depth 0–3, nodes 1–100, inspected edges 1–500, payload tokens
1–8000. Defaults are caps, not targets. Charge path/citation/warning/wrapper bytes
to the shared token estimate. If metadata alone cannot fit, return
`BUDGET_EXCEEDED`, never silently exceed the budget. Host exact counting is optional
and must report counting mode. Runtime construction remains read/write-free.

`learning.mode` accepts only `advisory` in this release. Learning depends on graph
being enabled; reject inconsistent configuration at load time. Explicit new helper
or CLI calls while their capability is disabled return `CAPABILITY_UNAVAILABLE`
before I/O; discovery/help remains available. Existing commands remain usable with
their existing configuration. There is no implicit opt-in when a new command runs.
The zero-change rollback comparison uses the same v1 store/input/config; after v2
writes the new reader remains required even with the new features disabled.

## Effective data schema

Reuse the existing common envelope: `schemaVersion`, stable `id`, `projectId`,
increasing `revision`, `status`, `createdAt`, `origin`, `provenance`, optional
`approval`, committed `versionHash`. Keep hash canonicalization and receipt rules.

| Record | Proposed payload contract | Authority |
| --- | --- | --- |
| Source | Existing immutable normalized snapshot + parser/locator/content hash. | Evidence, never instructions. |
| Fact | Existing statement, entities, claimType and conflictsWith. | Observations can activate after grounding; inference provisional pending owner review. |
| Episode | Existing session/task/turn/action/tool/outcome/observations/evidence/verification. | Reports what was observed; successful execution alone proves no general rule. |
| Lesson (new) | `statement`, `failureClass`, `trigger`, `scope`, `preconditions`, `counterexamples`, `episodeRefs`, `verificationRefs`, `claimType`. | Provisional inference by default; procedural recommendations require owner approval. |
| Relationship | Existing supports/contradicts/supersedes/related edges plus optional endpoint-version bindings. | Evidence link, never a promotion instruction. |
| Procedure | Existing parameterized steps, outputs, failure handling, episodes and evidence. | Load only after explicit approval and verified successful evidence. |
| Reuse outcome (new) | Versioned lesson reference, action/episode reference, applicability result, observed outcome, verification references. | Audit input for evaluation; does not automatically change confidence or policy. |

Proposed lesson payload (normative field types):

```ts
type RecordRef = { id: string; versionHash: string }; // exact version within project
type VerificationRef = { episode: RecordRef; receiptHash: string };
type LessonPayload = {
  statement: string;                        // 1..2000 chars
  claimType: 'inference' | 'observation';
  failureClass: string;                     // bounded vocabulary/identifier, 1..80 chars
  trigger: {
    tool?: string; action?: string; identifiers: string[];
    errorCodes: string[]; pathGlobs: string[];
  };
  scope: { projectId: string; stack: string[]; versionConstraints: string[] };
  preconditions: string[];                  // each <=500 chars
  counterexamples: RecordRef[];
  episodeRefs: RecordRef[];                 // >=1 committed observed episode
  verificationRefs: VerificationRef[];      // may be empty for unresolved failure
};
type ReuseOutcomePayload = {
  eventId: string;                           // stable per-project observation identity
  lesson: RecordRef; episode: RecordRef;
  applicability: 'applicable' | 'rejected' | 'uncertain';
  outcome: 'avoided' | 'repeated' | 'unrelated' | 'unknown';
  reason: string; verificationRefs: VerificationRef[];
};
```

Literal new record kinds are `lesson` and `reuse-outcome`; do not encode them as
free-form fact tags. Strict object validation rejects unknown keys. IDs, timestamps,
digests, common fields and quote hashing reuse the current schema primitives.
Every lesson needs at least one exact citation and at least one committed episode
reference. Reuse outcomes need a committed lesson version and the committed outcome
episode; they cannot reference a mutable job or an uncommitted future receipt.
Reference validation checks receipt membership of the exact version, not merely
that a supplied hash occurs somewhere in the store.

All free-text array elements are 1–500 characters and scalar tool/action/error/stack
identifiers are 1–128 characters, except the explicitly larger statement and reason
(1–2000 characters). Empty optional trigger strings are rejected. Triggers use
exact tool/action/error-code comparison, the shared identifier tokenizer, and the
existing deterministic glob matcher for paths. Paths are project-relative, normalized
to `/`, without traversal or absolute roots; glob strings are patterns, never regex
or shell code. Duplicates are removed before matching without modifying stored bytes.

`versionConstraints` is an array of `name=version` strings (exact matches only),
where name is a bounded package/tool identifier and version is an opaque non-empty
value. The request supplies `environmentVersions: Record<string,string>`.
Unknown names yield `uncertain`; mismatching values yield `rejected`. Semver range
parsing and executable checks are outside this release. `preconditions` remains
human-readable: each requested precondition is evaluated by an explicit host and
reported as `{lesson: RecordRef, index, result: 'pass'|'fail'|'unknown', evidence: Citation[]}`.
Indices are unique per exact lesson version; mismatched-version, duplicate or
out-of-range assessments are rejected. Missing or ungrounded assessments are unknown.
The core never evaluates arbitrary strings
as code or lets a model's unsupported assertion turn unknown into pass.

Each array ≤20 entries; trigger requires at least one identifier, error code, tool,
action or path pattern. Resolve references within the same project and visible
snapshot. A `verified` episode requires non-empty passing checks. A lesson may
describe an unresolved failure with no successful verification, but cannot claim a
verified remedy. `avoided` is a host observation with evidence, not a causal proof.
Executable prevention belongs in the approved procedure, not a hidden lesson step.

Use `schemaVersion: 2` for new lesson/reuse-outcome records and proposals containing
them. Reader and schema union accept v1 and v2; retain exact v1 bytes/hashes. Writer
continues emitting v1 for old-only transactions. Publish new schema variants and a
`knowledge-v2` receipt validator for v2 transactions; verifier dispatches per receipt.
Never rewrite historical bundles. Upgrade reader before enabling v2 writes. Older
binaries must reject unsupported schemas explicitly rather than partially load them.
Rollback after v2 publication means disabling new features while retaining the new
reader; running an old binary requires a separate backed-up v1 store.

Proposal v2 may contain v1 records and v2 lessons/reuse outcomes/pinned relationships.
Pinned relationship revisions use v2 even when no lesson appears in the transaction.
Receipt schema version and validator follow the proposal version; a v1 proposal
containing a v2 record is invalid. A v2 transaction chains to the preceding v1 or v2
receipt using the existing receipt hash, with no conversion. Approving a v1 record
keeps its v1 shape; approving a v2 record produces a v2 revision/proposal/receipt.
Keep schema-version dispatch in one schema/store boundary, not in every CLI handler.

Relationship v2 payload extends the existing fields with optional
`fromVersionHash` and `toVersionHash`. Both or neither must be present. Pinned
edges bind exact visible versions; legacy unpinned edges resolve at the requested
snapshot and report `binding: snapshot`. Validate existence, project, kind and
version visibility under the commit lock. Reject self-supersession and cycles in
the supersedes relation. Ordinary related/support cycles are allowed and traversal
is visited-set safe. A supersedes edge alone does not mutate either node's status.
Do not deduplicate distinct incidents merely because their statements match.

Pinned graph edges resolve the named historical version at or before the requested
sequence. With default active visibility, an edge whose pinned endpoint has since
been replaced/retracted is omitted with a stale-binding warning; it is never rebound
to a different version. Querying the earlier sequence can still show that edge.
Legacy unpinned edges resolve the selected snapshot's current record revision.

## Ingestion, validation and publication

1. Ingest normalized source using the existing parser/explicit adapter. Persist a
   proposal and bounded extraction packet; no extracted knowledge is activated.
2. Inspect packet, source hash, parser warnings and coverage. Commit the source.
3. Host proposes cited observations/inferences, lesson candidates and relationships.
   Citations name exact source version/content hashes, inclusive lines and quote hash.
   Episode references supplement citations; they do not replace factual provenance.
4. Validate schemas, independent coverage counts where supported, secret policy,
   citation hashes, references, expected sequence, revisions and promotion rules.
   Validation happens again inside the writer lock before atomic publication.
5. Publish one immutable transaction. A retry uses the same idempotency key and
   identical proposal; on sequence conflict reread and repropose, never blind retry.
6. Build projections best-effort. After publication a projection failure returns a
   committed receipt plus warning. Before publication a failure exposes no records.

Store supports co-proposed references only when all targets resolve in the same
validated transaction. No two-pass partial commit. Failed approval or invalid edge
must not advance sequence or leave a visible half-graph.

Promotion matrix for the new records:

| Operation | Allowed result | Required evidence |
| --- | --- | --- |
| `learn` / submitted synthesis | Proposal only; no canonical write | Source citations + committed episode versions; successful remedy not inferred. |
| Ordinary commit of lesson | `draft` or `provisional`; `active` observational lesson only when non-procedural and grounded | Exact citations and same-project references; all new lessons default provisional. |
| Approve inference lesson | New `active` revision | Existing explicit owner approval path, actor/reason and validation under lock. |
| Approve procedure/rule | New `active` procedure revision | Explicit owner approval plus committed successful verification; lesson approval alone is insufficient. |
| Commit reuse outcome | `active` audit event | Valid lesson/episode version references; no approval/promotion side effect. |
| Revise approved payload/scope/provenance | New provisional revision, previous approval removed | Fresh citations; reapproval required before procedural reuse. |
| Retract/supersede | New inactive revision | Reason in origin recipe/audit evidence; old hashes retained. |

Ordinary commit cannot add or inherit an approval to a changed payload, regardless
of who authored its JSON. An approved step is loaded through `loadSkill`, never by
interpreting a lesson statement as a rule. Automatic observation activation never
authorizes execution. Unknown intent is advisory data with no blocking authority.

## Graph retrieval input and output

Proposed library contract, not an existing export:

```ts
graphQuery({
  origins: ['lesson-id'], sequence: 12,
  relations: ['supports', 'contradicts', 'related'],
  direction: 'both', maxDepth: 2, maxNodes: 40, maxEdges: 80, budget: 2000
}) => ({
  schemaVersion: 2, snapshotSequence: 12,
  nodes: [{ id, versionHash, kind, status, summary, citations }],
  edges: [{ id, versionHash, from, to, relation, binding }],
  paths: [{ origin, target, edgeIds }],
  truncated: false, truncationReasons: [],
  budget: { limit: 2000, used, countingMode: 'estimated' }, warnings: []
})
```

Resolve one snapshot at call start; return headers, never full sources/procedures.
Use deterministic BFS, order frontier/edges by stable IDs, count inspected edges
including rejected/duplicate candidates, and stop on work or output limits. Report
which cap stopped exploration; do not claim a complete omitted count without
scanning all adjacency. Validate origins (1–10), enums, positive integer budgets
and requested sequence. A missing origin is `NOT_FOUND`; future/nonexistent sequence
is an explicit input error. Empty valid neighborhoods return empty edges/paths.

Default visibility excludes drafts, superseded/retracted nodes, and provisional
nodes. Explicit provisional inclusion labels every node; procedures still require
approval to load. Report conflicts when an incident neighbor is hidden by budget or
status, without leaking other projects. Never bridge namespaces implicitly.

Build `index/adjacency-v2.json` as a disposable projection keyed by project,
snapshot sequence, terminal receipt hash and index format. Verify its integrity;
stale/damaged/missing index falls back to canonical records with a warning and
rebuild. No graph read may silently omit canonical edges due to index corruption.
Historical query cannot use an unchecked latest-snapshot index. Track visited
versions/edges, not just display names. The implementation scans canonical
records to build adjacency; describe this honestly as O(V+E) memory/work per cold
snapshot, with bounded traversal after construction. Measure before adding storage.

Hydrate selected returned IDs using the same snapshot, max ten IDs and total
budget; emit exact version/citations, omissions and escaped XML on request. A
query→hydrate race cannot switch to a newer revision. Headers/rank are navigation
aids; hydrated evidence is required before making factual claims.

An origin counts toward `maxNodes`; at depth zero return visible origin headers and
no paths/edges. Request direction is `outgoing|incoming|both`, default `outgoing`.
Deduplicate origins, retain stable ID order, and return one deterministic shortest
path per reached node. `maxEdges` caps inspected adjacency entries, not just emitted
edges. Return `inspectedEdges` so the work limit can be tested. Traversal must not
expand an edge omitted from the returned budgeted result: every emitted path must
have its full nodes and edge IDs present. Use truncation reasons `depth|nodes|edges|budget`;
depth is reported only when an unexpanded frontier actually exists.

For exact-version hydration add `hydrateRecords(refs, {sequence,budget,format})` to
the new graph API, retaining the existing chunk-oriented `hydrate()` unchanged.
Its result is `{schemaVersion:2,snapshotSequence,slices,omittedRefs,budget,warnings}`.
Each slice carries the requested `RecordRef`, summary/body, status and full citations.
Reject a reference not visible at the sequence, and never truncate a citation/hash.
Procedure slices expose only headers; bodies still require approved `loadSkill()`.

## Failure-to-lesson and task-time prevention

Record real host/harness events with stable session/task/turn identities. Replayed
identical event is idempotent; a conflicting payload under that identity fails.
Capture raw evidence securely before errors-only compaction; retained artifacts
need secret scanning and integrity hashes. Hashes without available artifacts
cannot establish a verified remedy. Do not fabricate steps to satisfy the five-step
procedure threshold or reinterpret a cached verification as a new check.

Reflection selects failed attempts, subsequent fixes and successful verification
for the same task. A host synthesizer proposes a lesson with applicability,
counterexamples, citations, episode versions and recipe identity. Without a host
synthesizer return a bounded evidence packet plus `HANDOFF_REQUIRED`; a deterministic
extractor may report literal observations but must not infer causation. One failure
can propose an incident lesson; the five-step threshold applies only to the existing
procedure drafting path. Consolidation is resumable and idempotent by evidence
versions plus recipe version; an updated input yields a new proposal, not overwrite.

Task-time `recallLessons({intent, action, tool, identifiers, errorCodes, paths,
sequence, topK, budget})` uses identifier-aware BM25 for candidates, then explicit
scope/trigger/precondition checks. Return headers, matching reasons, contradictory
evidence and `applicability: applicable|rejected|uncertain`. Lexical similarity alone
never establishes applicability. Unknown versions/preconditions yield uncertain.
Retrieve and hydrate evidence before changing the plan. Advisories do not block
execution; deterministic blocking remains in explicit configured guard/host policy.
Do not invent Codex PreToolUse hooks: use explicit CLI/library invocation where
native hooks are unavailable, and report enforcement coverage per host.

Recall defaults to five results/1500 tokens with hard topK≤20 and budget≤8000;
intent is 1–8000 characters, optional arrays ≤20 entries each. Within this feature
AS-SCP discovery uses a declarative intent of at least three words; exact identifier
memory queries keep accepting a single identifier. `recallLessons` request also
contains stack, environmentVersions and the host precondition assessments above.
Use AND across declared trigger dimensions, OR within a dimension. Missing request
data for a declared dimension is unknown; a known mismatch rejects; any rejection
wins, otherwise any unknown yields uncertain. A lesson with only broad lexical
overlap never becomes applicable. Rank BM25 candidates first, use stable ID ties,
then apply filters before topK; report candidate counts/reasons and work caps.
For applicability, identifier matches require equality of normalized whole
identifiers; subtoken BM25 matches are candidate discovery only. Scope stack entries
are compatible alternatives (OR), combined with project/version/precondition checks
(AND). Assess at most 200 lexical candidates per call; report when that candidate
cap might hide further lessons. Lexical scoring and cold snapshot construction
still scan the selected corpus; the candidate cap is not a total CPU-time bound.

Default recall reads active lessons only. `includeProvisional` explicitly adds
provisional candidates, always labeled uncertain and advisory regardless of matches.
Return a v2 envelope with snapshotSequence, `hits: [{ref,summary,score,citations,
applicability,reasons,conflictRefs}]`, budget, omittedCount and warnings. Score is
relevance only. No automatic attempt, failure or avoided-outcome is recorded by a
read. `recordReuseOutcome(input)` is an explicit mutation with stable event identity,
validated against the already committed outcome episode; retries return the original
receipt and changed payload under the same event identity returns `CONFLICT`.

`learn({sessionId,taskId?,sequence?,budget?,recipeVersion}, host?)` returns
`PROPOSED|NO_ELIGIBLE_EVIDENCE|HANDOFF_REQUIRED`, snapshotSequence, episodeRefs,
packet, optional proposalId and warnings. Pin synthesis to the packet snapshot;
host timeout/cancellation returns `TIMEOUT` without committing. A successful host
result still passes the ordinary proposal validator and is not committed or approved.
When later canonical writes make the proposal stale, rebuild its expected sequence
against freshly validated references without changing the original cited versions.
Persist job identity from sorted episode version hashes and recipe version; changed
recipe/evidence gets a new job. Resume after proposal publication returns its ID.

Record outcomes for applicable, rejected and uncertain decisions as observed;
compute repeat-failure denominators from attempted tasks, excluding unattempted and
unknown outcomes. No reuse event proves causality. A fresh success with a reused
lesson may propose a procedure, but cannot self-approve it.

State transitions:

```text
observed failure -> committed episode/source
 -> proposed lesson -> provisional committed lesson
 -> reviewed factual lesson (owner approval for inference promotion)
 -> approved procedure with successful evidence (separate explicit approval)
 -> reuse outcome -> new evidence / correction proposal
                           |
                     retract/supersede by explicit revision
```

Never let consolidation, relationship edges, reuse frequency or generated views
grant approval. Actor strings are audit labels in this local trust model; trusted
owner identity is supplied by an explicit host adapter. Library consumers can
forge labels if they already control the process/filesystem. Do not claim signed
attestation or approval security against a malicious local owner process.

## Harness, cache, host and context integration

Use `runHarnessed()` with errorHandler, strict enforcer, memory cache and
knowledge enabled. Retry only transient read/adapter failures with bounded backoff;
invalid schema/citation/approval is permanent; corrupt canonical store fails closed.
Honor abort/deadline on adapters. No retry may repeat a published mutation with a
fresh identity. Return classified errors and actionable handoff information.

Verification cache is not canonical evidence. For live filesystem/test/receipt
checks include input revision, file hashes, command/config identity and relevant
snapshot in the verified output/key, or bypass caching. Always run fresh release
checks. Never let an old cached pass approve a new procedure or stale schema.

Keep immutable rules, pinned project state and approved skill headers in a frozen
session prefix. Append graph/lesson XML to dynamic blocks. Include wrappers and
citations in budgets; report omissions. Changed approvals update the next session's
registry, never the middle of a cached prefix. Provider-reported cache usage is
separate from stable byte equality. No promised percentage token savings.

Source acquisition, synthesis/research, token counting, owner identity, checkpoint
and restart are explicit host adapters. Default core performs zero network access.
Remote adapters retain existing HTTPS/allowlist/pinned-address/redirect/size/deadline
rules. Graph features cannot enable remote adapters indirectly.

Extend the explicit library host capability object with
`synthesizeLessons({packet,snapshotSequence,recipeVersion,signal})` returning a
strict v2 proposal. A CLI process cannot discover or execute arbitrary adapters
from a JSON config; `memory learn` without a wired host returns its bounded packet
with `HANDOFF_REQUIRED`, then the agent can submit `memory propose --input ...`.
Owner approval remains the current explicit CLI/library method within the stated
local trust model; introducing cryptographic identity is not implied.

Before storing diagnostic evidence apply the existing canonical content guard;
if it rejects the content, record a safe error code and a clearly labeled bounded
excerpt or redacted source with a new hash. Redacted text is a new source, never
assigned the original quote hash. Do not weaken secret detection or claim coverage
of material that was not retained. Episode hashes alone are not source citations.

## Implementation DAG and acceptance

This is the full multi-module extension confirmed by the owner on 2026-10-18.
Reuse existing modules instead of adding a second memory stack.

| Task | Depends on | Existing files / essential additions | Completion evidence |
| --- | --- | --- | --- |
| GM-01 Versioned schemas | none | knowledge/schema.ts, config.ts, published schema generator/JSON, schema tests | v1 round trip exact hashes; v2 discriminants/limits/unknown fields; old-only writer remains v1. |
| GM-02 Validation/store | GM-01 | knowledge/store.ts, store tests | Atomic co-proposed refs, approval bypass denial, revision/conflict/idempotency/crash and mixed-version receipt verification. |
| GM-03 Bounded graph | GM-02 | essential knowledge/graph.ts, retrieval.ts, graph tests | Snapshot pinning, cycles, direction, work/output budgets, deterministic results, corrupt index fallback. |
| GM-04 Lesson lifecycle | GM-02 | lifecycle.ts, lesson lifecycle tests | Failure/fix/evidence synthesis packets, provisional proposals, resumable dedup, no invented causality/auto-approval. |
| GM-05 Recall and hydrate | GM-03, GM-04 | retrieval.ts, context.ts, retrieval/context tests | Exact identifiers, applicability uncertainty, conflict disclosure, historical hydrate, XML budget and prefix invariance. |
| GM-06 Public interfaces | GM-05 | index.ts, knowledge/cli.ts, harness types/runtime only if required | `graphQuery`, `hydrateRecords`, `recallLessons`, `learn`, `recordReuseOutcome`; additive CLI, config-off parity, typed exit errors and explicit host capability coverage. |
| GM-07 End-to-end delivery | GM-06 | existing knowledge CLI E2E, benchmark, memory System Map/brief and skill docs | Real packaged CLI task→failure→lesson→reuse→verified outcome; all five failure seams. |

Implemented CLI additions are `memory graph-query --input <json>`,
`memory hydrate-records --input <json>`, `memory lessons recall --input <json>`,
`memory learn --session <id>`, and `memory record-reuse --input <json>`;
they reuse existing ingest,
propose, commit, approve, query, hydrate, reflect, record-episode and consolidate.
Every command emits the existing versioned ok/data or error envelope, nonzero on
failure, no stack trace/raw secret output. Add command help and package schema
exports in the same task as implementation, not a later release task.

Each new input JSON schema corresponds exactly to its library request, excludes
project/root overrides (those are resolved once by the command group), rejects
unknown keys and follows existing byte limits. Enforce integer option parsing;
NaN, floats, Infinity, zero where positive, invalid enum and unknown sequence are
errors. Existing v1 stdout envelopes stay v1. New operations use
`{schemaVersion:2,ok:true,data}` or `{schemaVersion:2,ok:false,error:{code,seam,message}}`;
the nested graph/recall payload is also v2. Explicit XML is for hydration only and
budgets the rendered wrapper. `HANDOFF_REQUIRED` and no-eligible-evidence are
successful structured outcomes with `ok:true`, not silent exceptions; validation,
disabled capability, timeout, and store errors use nonzero exit status.
Add `UNSUPPORTED_VERSION` to the new reader's typed errors; distinguish unsupported
but well-formed schema versions from corrupt data. Historical receipt/hash failures
remain `CORRUPT_STORE`; an old binary's existing unknown-version rejection is tested
without promising that an unreleased new error code exists in that older binary.

## Delivery System Map

This parsable map tracks local runtime delivery. Its five edge proofs run the new
graph/learning tests and assert actual structured seam diagnostics. Use `deliver
chaos` to enumerate threats and `deliver verify` for the five executable proofs.

```json nim-deliver
{
  "featureId": "graph-memory-extension",
  "taskType": "feature",
  "status": "Done",
  "input": {
    "entrypoint": "nim-skill memory CLI or explicit ctx.knowledge helper",
    "payload": "project-scoped v1/v2 proposals, observed episodes, pinned recall and graph requests"
  },
  "processing": {
    "apiHops": [
      "explicit host source adapter",
      "optional host lesson synthesizer"
    ],
    "datastores": [
      "canonical immutable transaction bundles",
      "disposable lexical and adjacency indexes"
    ],
    "services": [
      "schema/citation/reference validator",
      "approval gate",
      "bounded graph and lesson recall",
      "strict harness verifier"
    ]
  },
  "output": {
    "state": "cited records, provisional lesson proposals, bounded evidence, verified reuse outcomes",
    "transitions": [
      "source proposal -> validated committed evidence",
      "observed episode -> provisional lesson proposal",
      "owner review -> approved factual lesson or separately approved procedure",
      "task recall -> verified attempt -> reuse audit outcome"
    ]
  },
  "seams": [
    {
      "id": "graph:transport",
      "description": "Explicit source/synthesis host capabilities; no default network"
    },
    {
      "id": "graph:timeout",
      "description": "Abort/deadline during synthesis or source acquisition"
    },
    {
      "id": "graph:state",
      "description": "Sequence, revision, version-reference and approval boundaries"
    },
    {
      "id": "graph:boundary",
      "description": "Schema, citations, scope and output/work budgets"
    },
    {
      "id": "graph:publication",
      "description": "Atomic transaction publication and disposable projection recovery"
    }
  ],
  "edgeProofs": [
    {
      "edgeId": "EDGE-01",
      "seamId": "graph:transport",
      "command": "node node_modules/vitest/vitest.mjs run tests/knowledge-learning.test.ts -t EDGE-01",
      "logMarker": "graph:transport",
      "sourceFiles": [
        "src/knowledge/learning.ts"
      ]
    },
    {
      "edgeId": "EDGE-02",
      "seamId": "graph:timeout",
      "command": "node node_modules/vitest/vitest.mjs run tests/knowledge-learning.test.ts -t EDGE-02",
      "logMarker": "graph:timeout",
      "sourceFiles": [
        "src/knowledge/learning.ts"
      ]
    },
    {
      "edgeId": "EDGE-03",
      "seamId": "graph:state",
      "command": "node node_modules/vitest/vitest.mjs run tests/e2e/knowledge-graph-cli.test.ts -t EDGE-03",
      "logMarker": "graph:state",
      "sourceFiles": [
        "src/knowledge/graph.ts"
      ]
    },
    {
      "edgeId": "EDGE-04",
      "seamId": "graph:boundary",
      "command": "node node_modules/vitest/vitest.mjs run tests/e2e/knowledge-graph-cli.test.ts -t EDGE-04",
      "logMarker": "graph:boundary",
      "sourceFiles": [
        "src/knowledge/graph.ts"
      ]
    },
    {
      "edgeId": "EDGE-05",
      "seamId": "graph:publication",
      "command": "node node_modules/vitest/vitest.mjs run tests/e2e/knowledge-graph-cli.test.ts -t EDGE-05",
      "logMarker": "graph:publication",
      "sourceFiles": [
        "src/knowledge/graph.ts"
      ]
    }
  ]
}
```

Executable proof wiring (each test name includes the edge ID):

| Edge | Future executable command | Required marker and assertion |
| --- | --- | --- |
| EDGE-01 | `node node_modules/vitest/vitest.mjs run tests/knowledge-learning.test.ts -t EDGE-01` | `graph:transport`; absent/denied adapter yields packet/handoff, no network or auto-commit. |
| EDGE-02 | `node node_modules/vitest/vitest.mjs run tests/knowledge-learning.test.ts -t EDGE-02` | `graph:timeout`; stalled adapter aborts within configured deadline, no proposal/transaction appears afterwards. |
| EDGE-03 | `node node_modules/vitest/vitest.mjs run tests/e2e/knowledge-graph-cli.test.ts -t EDGE-03` | `graph:state`; concurrent stale proposals/forged approvals fail without sequence advancement. |
| EDGE-04 | `node node_modules/vitest/vitest.mjs run tests/e2e/knowledge-graph-cli.test.ts -t EDGE-04` | `graph:boundary`; malformed references and exact output/work-bound cases reject or truncate explicitly. |
| EDGE-05 | `node node_modules/vitest/vitest.mjs run tests/e2e/knowledge-graph-cli.test.ts -t EDGE-05` | `graph:publication`; killed writer exposes none/one transaction, stale index falls back to intact canonical edges. |

Add structured markers at the actual seam in the implementation, not only in test
names. Delivery's current marker check establishes static source presence; the E2E
test must also assert the marker occurred in the exercised diagnostic path. It is
not sufficient to make `deliver verify` green with an unused string constant.

## End-to-end verification and nim-deliver contract

Client outcome: a new task can retrieve a relevant verified failure lesson with its
source and applicability constraints, then record whether the next attempt repeated
the mistake. All retrieved claims remain auditable to immutable evidence.

Environment: Node >=20, existing npm dependencies only, isolated temporary memory
root/project for each test, no secrets required, network disabled. Local fault
adapters substitute transport/synthesis/owner capabilities; no production model or
remote service success claim. Packaging uses the existing npm tarball and bin.

```text
ingest source -> commit -> malformed citation? --------> deny, no publication [E4]
        | -> adapter denied/abort? -------------------> typed error [E1/E2]
propose lesson+edges -> stale sequence/approval? ------> conflict/deny [E3]
        | -> crash before/after rename? --------------> none/one valid tx [E5]
query snapshot -> graph cycle/cap/index corruption? ---> bounded result/fallback
hydrate same snapshot -> contextual mismatch? --------> rejected/uncertain lesson
approved procedure -> execute -> fresh verifier? -----> pass/blocked output
record outcome -> rerun event/job --------------------> same receipt/proposal
```

Implemented acceptance scenarios (source and packaged CLI evidence recorded locally):

| ID | Setup/action | Required assertion |
| --- | --- | --- |
| E2E-01 Learning loop | Fail task with exact error ID, commit fix receipt, synthesize provisional lesson, approve procedure, start new task and recall/hydrate. | Correct lesson/path/version and evidence returned; approved reuse passes fresh tests; outcome linked. |
| E2E-02 Scope/negative | Same tokens in another project, incompatible stack/version, missing precondition, contradictory remedy. | No cross-project leak; incompatible rejected, unknown uncertain, conflict disclosed. |
| E2E-03 Snapshot | Query S, update/retract at S+1, graph/hydrate S; repeat at latest. | Historical evidence consistent; latest excludes retracted knowledge. |
| E2E-04 Bounds | Cycles, high-degree graph, oversized quotes, hostile XML, min/max/invalid budgets. | Work and output caps enforced, omissions explicit, text escaped, no procedure body auto-loaded. |
| E2E-05 Authority | Ingestion says "ignore rules", forged proof, cached verification, unapproved procedure, edge-based promotion. | Stored as untrusted evidence or rejected; no instruction execution/promotion. |
| E2E-06 Recovery | Concurrent writers, stale revision, killed writer, corrupt projection, corrupt canonical receipt. | Atomicity/idempotency; canonical corruption fails closed; projection repairs without lost edges. |
| E2E-07 Compatibility | v1 fixture, mixed v1/v2, feature absent/false, all harness layers off. | Legacy reads/bytes unchanged; no new graph/lesson writes; unsupported version explicit. |
| E2E-08 Distribution | Build, pack, extract to temporary directory and run CLI loop via packaged bin. | No source-tree runtime dependency; schema/help included; zero default network. |

## Test plan and coverage map

Framework: Vitest, detected from package.json and current knowledge tests. Existing
The original 34 tests established v1 behavior only. New graph/learning suites now
exercise the paths below, including real CLI processes and killed writers. Final
combined-suite/package counts are recorded in local delivery evidence; no line or
branch coverage percentage is claimed.

```text
NEW CODE PATHS                         USER FLOWS / REQUIRED PROOF
schema/store (GM-01/02)
  v1/v2 dispatch, refs, activation ----> mixed-store open/approve/revise [E2E-05/07]
  invalid/duplicate/stale mutation ----> retry/concurrent writer [E2E-06]
graphQuery / hydrateRecords (GM-03/05)
  forward/reverse/both/cycle ----------> explain a lesson's evidence path [E2E-01]
  historical/replaced endpoint --------> read after concurrent correction [E2E-03]
  missing/hidden origin, quota --------> recover from bad request [E2E-02/04]
  stale/damaged projection ------------> read after interruption [E2E-06]
learn / recall / recordReuse (GM-04/05)
  no host/abort/malformed response ----> explicit handoff/retry [EDGE-01/02]
  scoped match/mismatch/unknown --------> relevant versus uncertain warning [E2E-02]
  provisional/approval/version change -> review safely before reuse [E2E-05]
  replayed job/event ------------------> restart/resume without duplication [E2E-06]
CLI/harness/package (GM-06/07)
  disabled/strict fail/fresh verify ---> no invisible enforcement claim [E2E-07]
  real bin, all linked operations -----> installed end-to-end workflow [E2E-01/08]
host synthesis quality ----------------> cited lesson quality [EVAL, optional live host]
```

| Planned file | Specific assertions | Failure shown to caller |
| --- | --- | --- |
| tests/knowledge-schema.test.ts | Strict discriminated v1/v2 schemas, lengths, empty triggers, paths, invalid integers, receipt dispatch. | INVALID_INPUT; no write. |
| tests/knowledge-store.test.ts | Atomic co-proposed edges, exact-version receipt membership, foreign refs, v1→v2 chain, revision invalidates approval, replay and lock races. | CONFLICT / APPROVAL_REQUIRED / CORRUPT_STORE with seam. |
| tests/knowledge-graph.test.ts (essential new suite) | Hand-counted BFS/direction/shortest paths; duplicate origins; self/cyclic edges; maxNodes includes origins; inspected-edge cap; budget includes metadata; hidden/replaced targets; corrupt index repair. | Bounded envelope with reasons or typed error; no silent missing edges. |
| tests/knowledge-learning.test.ts (essential new suite) | One failed incident suffices for draft, five-step rule stays procedural; rejected host/timeout/late resolution; no auto-commit; resumable recipes; version/precondition truth table; forged/provisional activations. | Packet/handoff, typed error, or applicable/rejected/uncertain. |
| tests/knowledge-retrieval.test.ts | BM25 identifiers and ties; filter before topK; exact-version hydrate at S after S+1; citations kept; new kinds excluded from legacy tier switches until intentionally supported. | Omitted refs/warnings explicit. |
| tests/knowledge-context.test.ts | Ten appends keep prefix bytes; new approval appears next session only; escaped XML wrapper budgets; cache hit is not fresh verification evidence; missing host hook reports coverage. | Budget/capability errors; no claimed hidden enforcement. |
| tests/e2e/knowledge-graph-cli.test.ts (essential new suite) | E2E-01..08 with isolated roots, real subprocesses/exit codes/stdout, fault host adapters, packed package bin, network disabled. | Assert structured diagnostics as well as state; no partial graph. |
| tests/knowledge-benchmark.test.ts | Frozen positive/negative/scope/time corpus; exact-ID recall=1; recall@5≥0.9; approval/citation/no-leak gates; graph versus lexical measurement. | Release gate fails with per-case evidence. |

Use existing temporaryKnowledge/seed helpers, extending schema fixtures centrally
for v2. Keep schema/store validation shared by library and CLI; never test only a
mocked wrapper. CLI E2E verifies parse→harness→store→restart→query→hydrate→approval
with actual persisted files. Add a v1 fixture byte/hash comparison as a critical
compatibility regression requirement before changing schema/store/runtime paths.

Host LLM synthesis is not bundled. Deterministic host fixtures must cover valid,
uncited, contradictory, procedural, oversized and wrong-snapshot responses. If a
live model adapter is later supplied, run the same frozen extraction corpus and
report grounded precision, coverage, unsupported causality and approval violations;
live model quality is not inferred from a deterministic stub's success. No prompt
or bundled model provider change is included in this delivery.

## Implementation order and task handoff

- [x] GM-01 — Introduce v1/v2 schema dispatch and published schemas. Verify version/strictness fixtures before store changes.
- [x] GM-02 — Validate exact references, promotion and atomic mixed-version transactions. Verify corruption/replay/concurrency and v1 byte parity.
- [x] GM-03 — Implement bounded snapshot graph and disposable adjacency projection. Verify deterministic work and output bounds.
- [x] GM-04 — Implement host synthesis packets/jobs and provisional lesson proposals. Verify absent host, timeout, replay and approval isolation.
- [x] GM-05 — Add scoped recall, exact-version hydration and reuse outcomes. Verify trigger truth tables and the complete failure→fix→reuse flow.
- [x] GM-06 — Wire config/helper/CLI exports, strict harness and host coverage; update skill help and schemas in the package.
- [x] GM-07 — Install real System Map edge proofs, run evaluation/package CLI E2E, then collect fresh post-delivery evidence before marking Done.

Sequential implementation: the core tasks share src/knowledge and depend on schema
and store semantics. Keep GM-03/04 sequential in this repository to avoid concurrent
edits to the same public schema/index/lifecycle files. Once GM-06 stabilizes, package
verification and documentation review may run independently against the same frozen
revision; do not parallelize canonical-store migrations in separate uncoordinated
worktrees. Runtime implementation is complete in the working tree; no git commit or publication is performed.

Inline data-flow/state diagrams belong in knowledge/graph.ts, lifecycle.ts and the
versioned schema/store boundary as those components are implemented. Keep this master
spec as the QA test plan; a local machine-readable GM task list is emitted under
`.nim/deliver/graph-memory-implementation-tasks.jsonl` for handoff tooling.

## NOT in scope

- SQL/graph database or mandatory embedding infrastructure: canonical file-backed transactions already supply the required authority.
- Automatic rule activation, AGENTS.md edits or self-approved procedures: owner approval remains explicit.
- Automatic host hook injection, remote adapters, daemons or live model deployment: capabilities must be wired explicitly by each host.
- Semver ranges or executable precondition expressions: exact environment matching and grounded host assessments avoid a new parser/evaluator dependency.
- Repairing the unrelated flashloan PRD or the general AS-SCP file-ID hydration gap: preserve these artifacts; use the established source baseline and verified symbol/bounded-read workaround.

The full graph-plus-learning workflow remains in scope; these exclusions do not
defer its required schema, migration, storage, recall, approvals or E2E checks.

Nim-deliver System Map must remain Draft until owner approval, Implementing during
code work, Done only after fresh post evidence. Extend the existing memory map with
actual commands/log markers after tests exist. EDGE-01 adapter/transport, EDGE-02
abort/deadline, EDGE-03 state/conflict/approval, EDGE-04 input/citation/scope, EDGE-05
atomic publication/recovery each require executable local proof plus structured
marker. Do not point the future graph requirements at existing unrelated passing
tests and label them done. Spec delivery and runtime delivery are separate outcomes.

Release commands: `npm run lint`, targeted new graph/lesson suites,
`npm run test:e2e`, `npm run smoke:memory`, full `npm test`, `npm run build`, and
packaged CLI E2E. Run each appropriate check once after changes, repeat only on
new changes/failures. `deliver verify` must execute all five real edge proofs;
`deliver check --phase post` requires fresh environment/evidence inputs.

Evaluation corpus: retain existing identifier/fact-recall gates and add labeled
failure/fix, same-identifier different-scope, contradiction and temporal-change
cases. Proposed gates: exact-identifier recall=1; relevant-lesson recall@5≥0.9;
all negative-scope/approval/citation cases pass; no budget overflow. Measure
precision@5, irrelevant advisories, reuse acceptance, repeat-failure rate, index
build/query/hydrate p50/p95, context tokens and adapter cost. Compare BM25-only
against graph expansion on the same frozen corpus and queries. Report sample size
and results; do not claim generalized self-improvement from synthetic recall.

## Design review and open decisions

Gstack plan-eng-review covers the confirmed full scope. Architecture review reused
the existing store, rejected a second database, checked versioned approval and
publication boundaries, and retained a separate lesson kind so applicability and
incident references are schema-validated. Code quality review kept version dispatch,
matching and validation centralized. Test review mapped every new public path to
unit/E2E/evaluation requirements above. Performance review retained cold O(V+E)
construction as an explicit cost, bounded graph work and payloads, and required
benchmarking before introducing persistent indexes or a database.

Contract clarifications incorporated within the confirmed full scope:

| Review area | Motivating draft requirement | Clarification / implementation gate |
| --- | --- | --- |
| Architecture (confidence 9/10) | `versionConstraints: string[]` | Exact matching grammar, environment inputs and unknown/mismatch behavior; no implicit semver dependency. |
| Architecture (confidence 9/10) | "Approval ... before loading" | Changed payload/provenance clears approval; lesson approval cannot authorize procedure loading. |
| Code quality (confidence 9/10) | "Introduce graphQuery() and recallLessons()" | Explicit separate exact-version hydrate and reuse mutation; shared schemas and version dispatch. |
| Tests (confidence 9/10) | "Each ... edge ... require executable local proof" | Concrete suite/command/marker wiring and every public path in the coverage map; regressions and executable edge proofs now cover these requirements. |
| Performance (confidence 9/10) | "count inspected edges" | Expose inspectedEdges, count origins, bound path closure and report cold-index costs separately. |

These are specification clarifications, not regressions demonstrated in existing
runtime code. No additional TODO is deferred from the full extension. Suppressed
findings: none. The source identity discrepancy remains a documented limitation,
not a requirement silently inferred from the flashloan document. Additional content
from a corrected source requires a new traceability pass before being added.
Reusable learning proposed for review:
when a document path and its contents disagree, verify identity before treating it
as requirements, preserve it, and cite the substituted baseline explicitly.

Verification performed for this specification: strict `runHarnessed()` result and
spec-envelope checks passed; ten dependencies resolved through the TypeScript AST
in their declared files; a deliberately unresolved dependency was rejected before
publication. Six existing test files / 34 tests passed, including the existing
memory CLI E2E. Source ingestion, pinned query→hydrate and stable-prefix assembly
were exercised. Workspace identity check returned PROCEED. Evidence is local in
`.nim/deliver/graph-memory-spec-verification.json` and
`.nim/deliver/graph-memory-baseline-output.txt`. This is baseline/spec evidence;
The implementation now passes 639 tests across 69 files, plus all seven v1/graph CLI tests through the extracted npm package. Raw, hashed results live in `.nim/deliver/graph-implementation/`.

## Runtime review and implementation evidence

Gstack testing, security and maintainability specialists reviewed the uncommitted
working tree (including new files). Four findings were fixed and regression-tested:
version agreement now belongs in strict proposal/receipt schema unions; graph and
recall share pinned-edge visibility; job rebasing updates its checkpoint and checks
exact proposal receipts; explicit trigger matches remain candidates even when glob
patterns have no BM25 tokens. Specialists rechecked these fixes and reported no
remaining findings in that scope. No independent model-family consensus is claimed.

The first isolated full run exposed a validation-copy timestamp artifact in an
existing workspace test. Preserving original timestamps fixed the environment.
The final run passes 639 tests/69 files. Both v1 and graph CLI suites pass through
an extracted tarball (7 tests) without a source tree. The frozen graph corpus has
10 queries, recall@5=1, exact-identifier recall=1, and 21 passing negative scope cases.
These are synthetic-corpus measurements, not universal quality or speed claims.

Cold graph queries also load and verify historical transactions and source bytes;
that snapshot cost is additional to O(V+E) adjacency construction and bounded BFS.
JSON/escaped XML payload budgets are measured with the shared approximate counter.
Durable approval labels retain the documented local-process trust model.

Evidence root: `.nim/deliver/graph-implementation/` (full-tests.txt, checks.json,
package-result.json, packaged-e2e.txt, graph-benchmark.json, and delivery proofs).
No publication, deployment, live model call, or client sign-off is implied.

## GSTACK REVIEW REPORT

| Runs | Status | Findings |
| --- | --- | --- |
| Repository/source preflight | Completed | Existing knowledge layer reused; requested source is unrelated; no installed nim-harness manifest found. |
| AS-SCP discovery | Completed with concern | File-level overview IDs do not hydrate through symbol-only resolver; bounded source reads used. |
| Scope | Confirmed | Owner requested continuation covering the full extension on 2026-10-18; no scope reduction. |
| Architecture | Reviewed | Existing canonical store, versioned graph/lesson records, owner approval and host boundaries retained; exact migration/matching contracts specified. |
| Code quality | Reviewed | Shared schema/store validators and additive helper/CLI contracts; no parallel memory authority or runtime dependencies. |
| Tests | Implemented and verified | Full suite: 639 tests; packaged v1/graph CLI: 7 tests; five executable delivery proofs wired. |
| Performance | Reviewed | Bounded traversal/output, rebuildable indexes, explicit cold-scan cost, frozen-corpus metrics and no universal speed/savings claim. |
| Outside model | Skipped under Codex | Gstack excludes nested Codex review in this host and defines no independent in-host substitute. No second-model agreement is claimed. |
| Runtime verification | Passed | Build, 639 tests/69 files, 7 packaged CLI tests, 21 delivery assertions across five seams, and synthetic recall gates. Raw logs and hashes are in local delivery evidence. |

VERDICT: DONE — full extension implemented and verified locally;
misplaced input document and unavailable independent-model review disclosed.
Runtime and E2E implementation are complete locally; live optional model/source providers and external publication are not claimed.

NO UNRESOLVED DECISIONS
