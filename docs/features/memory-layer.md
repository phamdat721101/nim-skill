# File-backed agent memory

## Client outcome

An agent retains source-grounded knowledge across sessions, retrieves bounded evidence
for a task, learns from recorded outcomes, and activates reusable procedures only after
explicit approval. No SQL server, database dependency, or model service is required.

## Audience

Host-agent authors and CLI users running nim-skill on a local Node 20+ workspace.

## Scope

Immutable local transaction bundles and receipts; source normalization; cited proposals;
semantic/episodic/procedural records; BM25 and optional file-vector recall; stable context
prefixes; research/handoff adapters; reflection, provisional corrections, and procedure
drafting; legacy-log import; published schemas and installable skill discovery.
Opt-in graph/learning adds v2 lesson and reuse records, pinned evidence edges,
bounded traversal, exact-version hydration, explicit host synthesis and scoped
advisory recall. Contracts: `docs/prd/graph-memory-implementation.md`.

## Non-goals

No SQL or vector database, bundled OCR/transcription/model provider, automatic source
instruction execution, automatic AGENTS.md edits, always-on MCP server, cloud deployment,
or claim that citation/schema validation proves semantic truth. Network filesystems are
outside the supported writer-lock/durability contract. A remote adapter owns TLS and
destination-address pinning; the core never performs an implicit remote fetch.

## Alternatives considered

Replacing the existing best-effort MemoryHelper would break verification-cache and session
semantics. SQLite/vector services would conflict with the requested local-file design.
Canonical editable Markdown would make transactional revisions and receipts ambiguous.

## Selected approach and why

The existing memory cache remains unchanged. `harness.knowledge` adds a separate helper
whose commits fail explicitly. Records and normalized source snapshots are authoritative;
wiki, skill, and index files are projections. Host agents propose cited knowledge; the
harness validates fields, exact source references, coverage, revisions, and promotion.

## Risks

Semantic interpretation still needs labeled evaluation and review. Local files are
plaintext; receipt hashes establish consistency, not signatures against a hostile local
account. Directory-flush support varies by filesystem and is reported in commit warnings.
Queries verify committed history and load the selected corpus; this is not an unbounded
enterprise search service. Budgets use the shared approximate counter except where a host
supplies research counts. Generated procedure steps require parameterization review.

## Acceptance criteria

- Source proposals survive restart; incomplete staging never becomes query-visible.
- Stale revisions, forged citations/locations, invalid coverage, and implicit promotion fail.
- Repository batches commit atomically; pending consolidation proposals can resume after unrelated writes.
- Retrieval supports exact identifiers, contradictions, failures, procedures, and bounded hydration.
- Stable context bytes remain unchanged across ten turns; research overflow is rejected intact.
- Handoffs represent current state, including A -> B -> A; unsupported hosts return HANDOFF_REQUIRED.
- A complete CLI flow and all five delivery edges pass executable tests.
- The fixed 50-document labeled benchmark passes correctness gates and reports actual measurements.
- Build, full regression suite, schema regeneration, and extracted npm-package smoke checks pass.

## Rollout and rollback

Enable `harness.knowledge` per project. Absent/false leaves the helper and episode writes
disabled. Existing memory/session/lesson stores are never migrated or deleted. Import is
explicit and idempotent. Roll back by disabling knowledge; retained bundles remain intact.
The feature ships through the existing npm package and skill installer; no new binary.
Enable `knowledge.graph` and `knowledge.learning` together for learning. After v2
writes keep the new reader even with features disabled; older binaries require a
separate v1 backup. Existing v1 bundles are never rewritten.

## Environment contract

Node >=20, existing commander/typescript/zod dependencies, ordinary local filesystem with
atomic rename and hard links. No required secrets or network. Host capabilities are supplied
through the library. Local verification contract: `.nim/deliver/memory-contract.json`.

## Post-delivery evidence

Local build/test/package evidence is recorded under `.nim/deliver/`. This is reproducible
local acceptance evidence, not production deployment or independent client sign-off.
Detailed interfaces and methodology: `docs/prd/memory-layer-implementation.md`.

Graph extension acceptance evidence: `.nim/deliver/graph-implementation/`.
