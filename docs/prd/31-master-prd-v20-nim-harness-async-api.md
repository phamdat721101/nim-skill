# 31 — Master PRD v0.19 — nim-harness: Unified Async Harness API (`harnessd`) & One-Line `harness` CLI

> **Status: IMPLEMENTED (2026-12-21). Delivery map verified (`deliver verify`: 21/21 PASS). Amendments A1–A22 are applied. The R1 as-built notes cover the deviations.**
> **Date:** 2026-12-21 · **Owner:** phamdat721101 · **Location:** `/Users/phamdat/pqd/nim-skill`
> **Source Document:** `~/Downloads/unified_async_agent_harness_api_setup_prd_v1_2.md` (PRD-UNIFIED-ASYNC-HARNESS-V1.2)
> **Delivery Standard:** `nim-deliver` contract (System Map, seams, 5 chaos threats, 5 executable edge proofs)
> **Runtime Target:** Node.js 20+ · TypeScript · Vitest · zero new runtime deps · zero outbound network by default

## Context

The PRD `~/Downloads/unified_async_agent_harness_api_setup_prd_v1_2.md` (PRD-UNIFIED-ASYNC-HARNESS-V1.2) proposes one
bash-callable `harness` CLI + `harnessd` API unifying Router / Context / Memory / Execution / Guardrails, async-by-default
jobs (job_id/batch_id DAGs), resumable state, a deterministic commit gate with receipts, a `revalidate` pass, a refusal
classifier, and async memory consolidation (AutoDream / Skillify / code graduation).

nim-skill (v0.18.0) already ships most *synchronous* layers (runHarnessed guard→errorHandler→monitor→enforcer, budget/
duration caps, logcompact, knowledge graph memory, AS-SCP search, throttle checkpoints, deliver, hooks). What it lacks is
the **async execution plane**: no job queue, no job catalog, no worktree isolation, no daemon/API, no commit gate with
receipts, no revalidate/refusal stages, no consolidator. Goal: add that plane as one new primitive **`nim-harness`**
that *composes* existing primitives instead of re-implementing them, so an agent with one bash tool can drive
`harness run --async → status → tail → revalidate → commit → merge → memory consolidate`.

External check (2026-12-21): deepsec (scan→investigate→**revalidate**→enrich→export, resumable dot-folder, sandboxes)
and AI SDK `HarnessAgent` v2 (durable execution) are real; the PRD's `@ai-sdk/tool-bash` package name is unverified.
Decision: adopt the **patterns**, add **zero** runtime deps (WR-05).

### Owner decisions (2026-12-21)
1. Runtime: **full `harnessd` daemon** (Unix socket / `127.0.0.1:4310`, `/v1/*` + SSE).
   Reconciled with local-first: binds local-only, opt-in (`harness serve`), and the CLI falls back to the same engine
   in-process when no daemon is running — one engine, two transports.
2. Storage: **keep JSONL + BM25** (extend existing knowledge store; no SQLite; Node ≥20 stays).
3. Isolation: **git worktree + local dir** behind an `IsolationAdapter`; remote sandbox = documented stub contract only.
4. Process: write PRD + tasks → compile verified spec envelope → Gstack review + nim-deliver map/chaos → TDD build → e2e.

Two deliberate PRD deviations (recorded in the PRD's "Design review" section):
- `harness.yaml` → a JSON `harnessd` block in `nim.json` (prior accepted decision: no YAML parser dep). `harness init` writes it.
- OTel/Langfuse exporters, checkpoint encryption, remote-sandbox execution → out of v1 (no deps / no key mgmt). The
  telemetry is a FileSink, per-job `events.jsonl`, and daemon SSE. Remote is an interface stub with a documented contract.

## PRD layer → existing nim-skill reuse map (gap analysis)

| PRD item | Already in nim-skill (reuse) | Gap the upgrade fills |
|---|---|---|
| Cost/time caps | `guard/budget.ts` `createBudgetHelper`, duration `AbortController` (`harness/runtime.ts:326`) | batch-level cap + graceful PAUSE/resume |
| Error recovery | `error-handler/recover.ts` `run()`, `classify()`, `remediation.ts` | per-job retry of `transient` class |
| Truncated stderr | `logcompact/compact.ts` `compact()` errors-only, `createLogCompactHelper` (artifact store) | `exit_code + last 15 lines` tail |
| Verification gate | `enforcer/output-enforcer.ts` `verifyOrHeal` with the `command`/`test` strategies, strict | wire as commit gate |
| Secrets | `security/secrets.ts` `redactSecretText`, `isSecretField`; `content-hash.ts` `sha256` | diff leak scan + env-value leak + worker env scrub |
| Receipts | knowledge hash-chained receipts (`knowledge/store.ts:198`, `schema.ts:103`) | job receipts reuse the same chain pattern |
| Locks/resume | knowledge `.write-lock` + pid liveness + `recover()` (`store.ts:178-245`) | extract → shared helper, reuse for job claims |
| Context KV prefix | `knowledge/context.ts` `MemoryContextSession` (`prefixHash`), `packMemory` XML, `researchMemory` ≤500 tok | `harness ctx` ≤400-token `<context>` tail |
| Graph memory | `knowledge/graph.ts` `graphQuery`/`hydrateRecords` (json\|xml, 1-hop), `recallLessons` | causal edge kinds + job→episode capture |
| AutoDream/Skillify | `knowledge/lifecycle.ts` `consolidateMemory` (≥5 verified episodes → draft procedure → `skills/drafts/*/SKILL.md`) | run it as an async job per batch |
| Handoff watchdog | `knowledge/context.ts:78` `handoffMemory` (150k / 75%) | call from `harness ctx` |
| Model router | `profile/index.ts` `detectTier`/`applyProfile` | deterministic complexity → tier env per job |
| Telemetry | `monitor` `FileSink`, `TraceRecord`, dashboard | optional `job{jobId,batchId}` trace field + SSE |
| Async jobs, DAG, worktrees, daemon, scope gate, refusal, revalidate, merge, prefilter | **none** | new |

## Recommended architecture: primitive `nim-harness`

One engine, two transports. Nothing changes unless a `harnessd` block exists in `nim.json` (byte-identical-off).

```
harness <verb> ──► src/harnessd/client.ts ──(socket alive?)──► harnessd HTTP (unix sock | 127.0.0.1:4310)
                                    └──(no daemon)──► in-process ─┐                     │
                                                                  ▼                     ▼
                     src/jobs/engine.ts  (submit · status · tail · revalidate · commit · merge · export)
                        ├─ catalog.ts    .nim/harness/ file-backed resumable state (atomic tmp+rename, claim locks)
                        ├─ scheduler.ts  DAG topo + concurrency + deps + budget pause + resume-skip
                        ├─ worker.ts     async spawn, timeout+kill, stdout/stderr files, logcompact tail
                        ├─ isolation.ts  IsolationAdapter: local | git-worktree | remote(stub)
                        ├─ prefilter.ts  static regex/glob matcher plugins → candidate files → fan-out
                        ├─ router.ts     complexity → model tier (env NIM_MODEL_TIER) via profile
                        ├─ gate.ts       commit gate: scope + secrets + refusal + verify(exit 0) → commit + receipt
                        ├─ receipt.ts    hash-chained receipts (shared chain helper with knowledge)
                        └─ merge.ts      sequential merge queue + worktree prune
guards (src/guard/): scope.ts (git diff --name-only ⊆ allowedPaths), refusal.ts (deterministic classifier),
                     credentials.ts (worker env allowlist; secret-named vars never passed; egress list declared)
memory  (src/knowledge/): job→episode capture, causal edges, graduation candidates, consolidate-as-job
context (src/knowledge/context.ts): assembleTurnContext() → ≤400-token <context> XML over a frozen prefix
```

Async = `harness run --async` writes the batch to the catalog, then either hands it to the daemon or spawns one detached
scheduler process (`nim-skill harness worker --batch <id>`, `detached:true, unref`). It prints the handle in <50 ms.

### Data schemas (Zod in `src/jobs/schema.ts`, JSON Schema generated to `schema/harness-*.json`)

**Config** `nim.json → harnessd`:
`{ socket?: string, port?: 4310, stateDir: ".nim/harness", isolation: "local"|"git-worktree", worktreeRoot: "../workspaces",
maxParallelJobs: 4, maxCostUsd?, maxDurationMs?, tailLines: 15, maxOutputChars: 30000, prefilterPlugins: string[],
router: { tiers: {fast: string, frontier: string}, complexityThreshold }, guards: { enforcePathScope: true,
requireExitZero: true, blockSecrets: true, refusalClassifier: true, revalidate: { enabled, command? }, envPassthrough:
string[], egressAllowlist: string[] }, verificationCommands: string[], memory: { captureEpisodes: true,
consolidateOnClose: false, graduationThreshold: 5 } }`

**JobSpec** (one DAG node): `{ id?, kind: "command"|"agent"|"consolidate"|"revalidate", argv: string[] | shell: string,
isolation?, allowedPaths: string[], verify?: string[], dependsOn: string[], timeoutMs?, maxCostUsd?, env?: string[],
complexity?: "low"|"high", inputs?: { files: string[] } }`. The ID is `j_<sha256(canonical spec)[:8]>` when omitted.
`specHash` = sha256 of the canonical spec.

**BatchSpec** (`tasks.dag.json`): `{ version: 1, base: "HEAD", concurrency?, maxCostUsd?, maxDurationMs?, prefilter?:
{ plugins: string[], fanOut: { template: JobSpec, groupSize } }, jobs: JobSpec[] }`. Rejected if the DAG has a cycle or
an unknown `dependsOn`. The batch ID is `b_<sha8(canonical batch)>`, which makes re-runs idempotent.

**JobState** (`.nim/harness/jobs/<id>/state.json`): `{ jobId, batchId, specHash, status: QUEUED|RUNNING|PASSED|FAILED|
REFUSED|BLOCKED|PAUSED|CANCELLED|COMMITTED|MERGED, attempt, pid?, progress?, startedAt?, endedAt?, exitCode?,
errorClass?, tail: string[] (≤tailLines, errors-only compacted, redacted), artifactUri?, refusal?: {detected, pattern},
worktree?: {path, branch, baseSha}, cost?: {usd, tokens}, revalidate?: {verdict: true-positive|false-positive|fixed|
uncertain, at}, commit?: {sha, receiptHash} }`. Each job also has `events.jsonl` with `{seq, at, type, data}`, plus
`stdout.log` and `stderr.log`. Jobs report cost by writing `$NIM_JOB_COST_FILE` as `{usd, tokens}`.

**Receipt** (`.nim/harness/receipts/<seq12>-<jobId>.json`): `{ schemaVersion: 1, sequence, previousReceiptHash, jobId,
batchId, specHash, baseSha, diffHash, changedFiles[], checks: [{name: scope|secrets|refusal|verify:<cmd>|revalidate,
passed, detail}], preCommitHash, commitSha, createdAt, receiptHash }`. The commit carries the trailer
`Nim-Receipt: <preCommitHash>`. Verification recomputes `preCommitHash`, compares it to the trailer, and checks
`commitSha == rev-parse`. This breaks the hash↔commit cycle.

### API contract (daemon routes = engine methods = CLI verbs; all JSON)

| CLI | Route | Input → Output |
|---|---|---|
| `harness init [--dry-run]` | `POST /v1/init` | `{template?, dryRun}` → `{created[], skillDoc: <abs path>}` |
| `harness ctx "<intent>" --files a,b --format xml` | `POST /v1/context/assemble` | `{intent, files[], budget:400}` → `{xml, tokens, prefixHash, handoff}` |
| `harness run --async --dag f` / `--cmd` | `POST /v1/jobs/batch` · `/v1/jobs/run` | BatchSpec/JobSpec → `{batch_id, jobs[], status:"RUNNING"}` |
| `harness status --batch b [--wait 10s]` | `GET /v1/jobs/:id/status` | → `{batch_id, <job>: "PASSED"\|"RUNNING(42%)"…, refusal?, tail?}` |
| `harness tail --job j --errors-only --lines 15` | (status payload) | → `{exit_code, lines[]}` |
| `harness revalidate --batch b --async` | `POST /v1/jobs/:id/revalidate` | → `{job_id, verdict}` |
| `harness commit --job j --msg m` | `POST /v1/jobs/:id/commit` | → `{committed, sha?, receipt?, blocked?: checks[]}` (exit 1 when blocked) |
| `harness merge --batch b --prune` | `POST /v1/jobs/batch/:id/merge` | → `{merged[], stoppedAt?, pruned[]}` |
| `harness export --batch b --out dir` | — | writes `md-dir` report |
| `harness memory ingest\|consolidate --async --session b` | `POST /v1/memory/*` | delegates to knowledge ingest / consolidate job |
| `harness serve [--socket p\|--port n]` | `GET /v1/events/stream` (SSE) | tails `events.jsonl` (0 LLM tokens) |

Setup errors print the absolute path of the bundled `skills/nim-harness/SKILL.md` (deepsec pattern). The `harness` bin
is an alias to `dist/harness-cli.js`, which calls the same commander group as `nim-skill harness`. The SKILL header
stays ≤65 tokens.

### Guard semantics (all deterministic, 0 LLM tokens)
- **Scope**: the commit gate rejects the commit if any `git diff --name-only <baseSha>` path falls outside the job's
  `allowedPaths` globs. It reuses the glob matcher from `lessons/match.ts`.
- **Secrets**: it scans the added diff lines with `RAW_SECRET`/`redactSecretText`. It also checks whether any host env
  value whose *name* matches `isSecretField` (length ≥8) appears verbatim → `secrets` check fails.
- **Credentials**: worker env = `PATH, HOME, LANG` + `envPassthrough`. Secret-named vars are never passed through.
  `egressAllowlist` is declared and handed to the remote adapter contract. For local mode it is documented as advisory.
- **Refusal**: a regex table runs over the tail of agent-kind output ("I can't/cannot help", "I'm unable to", "As an AI",
  policy refusal markers). Combined with an empty diff, a match sets `REFUSED`, records the pattern, and the job is never
  retried blindly.
- **Revalidate**: by default it re-runs `verify` in a *fresh* isolation at the job's commit (independent of the job
  process). An optional `revalidate.command` host adapter (e.g. `claude -p`/`codex exec`) returns a deepsec verdict
  JSON, which is validated with Zod.
- **Exit-0 gate**: the verify commands run through `verifyOrHeal` with `mode:"strict"` and `maxHeals:0`. Every check
  must pass before `git commit`.

### Memory semantics (evidence-first, owner-approved)
- Job end → `recordEpisode` (existing) with `{jobId, batchId, status, errorClass, tailHash}` as a cited episode.
- (Superseded by **R1**.) A FAILED→later-PASSED job with the same task id runs `learn()` with a deterministic
  synthesizer → **provisional** v2 lesson (`episodeRefs`=fail, `verificationRefs`=pass) + pinned v2 `related` edge
  `fail-episode → lesson`. Nothing is auto-approved; procedures still need `approve()`.
- Graduation is *derived*, not stored: `graduationCandidates(store, threshold)` counts `reuse-outcome` records per lesson
  and returns the lessons at or above the threshold as "graduate to linter/CLI" proposals. There is no schema migration.
- `harness memory consolidate --async --session b` queues a `consolidate` job that runs `consolidateMemory` over that
  batch's episodes → draft `SKILL.md` (existing `rebuildViews`).

## Delivery sequence (after plan approval)

1. **Solution PRD**: `docs/prd/31-master-prd-v20-nim-harness-async-api.md` (+ a `.gitignore` `!` exception) holding
   the content above, then `31-tasks-nim-harness.md` (bite-sized TDD tasks).
2. **Gstack review**: run `/plan-eng-review` on PRD 31 (architecture, edge cases, failure modes, tests). If it is
   runnable, also run `/codex` as an outside voice. Fold accepted findings back in and append a `GSTACK REVIEW REPORT`.
   If a skill can't run here, say so; never fabricate a score.
3. **Verified spec**: `nim-skill search overview "async harness job engine worktree commit gate"` → graph → hydrate →
   `search compile` (SpecEnvelope with AST-verified deps: `runHarnessed`, `verifyOrHeal`, `run`, `compact`,
   `consolidateMemory`, `MemoryContextSession`, `graphQuery`, `sha256`, `redactSecretText`, `detectTier`) under the
   strict enforcer `spec-envelope` strategy. Then `nim-skill deliver map --feature nim-harness` + `deliver chaos`.
4. **Build (TDD, `tsc --noEmit` + targeted vitest at every task boundary)**:
   - T1 schema.ts + config block + catalog + shared lock helper (extracted from knowledge store, knowledge re-imports it)
   - T2 isolation adapters + worker (async spawn, timeout/kill, tail via logcompact)
   - T3 scheduler: DAG, concurrency, resume-skip, budget pause, transient retry via `run()`, prefilter, router
   - T4 guards scope/refusal/credentials + gate + receipt + revalidate + merge
   - T5 harnessd server/client/SSE + CLI group + `harness` bin + init/doctor
   - T6 `assembleTurnContext` (`harness ctx`) + handoff watchdog call
   - T7 memory: episode capture, causal edges, graduation, consolidate job
   - T8 packaging: `skills/nim-harness/SKILL.md`, `src/install.ts` PRIMITIVES (on top of the pending nim-architect diff,
     which stays as-is), `src/index.ts` exports, schema gen script, README/CHANGELOG/AGENTS/root SKILL.md, version 0.19.0
     sync (also fixes the stale root SKILL.md 0.17/clawhub 0.15)
5. **Finish**: e2e (below), `deliver verify`, `workrule check`, WR-06 log entries for each primitive that actually
   fired, cited provisional lessons via `nim-skill memory propose`, changed-state-only handoff.

## Critical files
- New: `src/jobs/{schema,catalog,scheduler,worker,isolation,prefilter,router,gate,receipt,merge,engine}.ts`,
  `src/harnessd/{server,client}.ts`, `src/cli/commands/harness.ts`, `src/harness-cli.ts`,
  `src/guard/{scope,refusal,credentials}.ts`, `skills/nim-harness/SKILL.md`, `tests/harness-*.test.ts`,
  `tests/e2e/harness-cli.test.ts`
- Modified (small): `src/config.ts` (`harnessd` block), `src/knowledge/{store,schema,graph,context,lifecycle}.ts`,
  `src/monitor` TraceRecord (optional `job`), `src/cli.ts` (register group), `src/index.ts`, `src/install.ts`,
  `package.json` (bin `harness`, version)
- Untouched: `runHarnessed` behavior (except the optional trace field), with byte-identical-off verified by the
  existing suite

## Verification (end to end)
- `npm run lint && npm test` green, with the current ~616-test suite showing zero regressions; then `npm run build`.
- `tests/e2e/harness-cli.test.ts` runs on a temp git repo against both transports (in-process and `harness serve` on a
  temp socket):
  1. `run --async` with a 3-job DAG returns `batch_id` in under 50 ms. Kill one job's pid mid-run, re-run the same DAG,
     and assert the PASSED jobs are skipped (attempt unchanged) while the killed job requeues (attempt 2). Then assert
     `git worktree prune` leaves no stale entries.
  2. The commit gate blocks three cases with exit 1 and the named check: an out-of-scope edit, a leaked
     `FAKE_API_KEY` value, and a failing verify. A clean job commits, and the receipt `preCommitHash` equals the commit
     trailer with `commitSha == HEAD`.
  3. Refusal fixture output → `REFUSED`. A DAG cycle → rejected. A budget cap → `PAUSED`, and the re-run resumes.
  4. `ctx` called 5 times: identical `prefixHash` bytes, each tail ≤400 tokens (`src/tokens.ts`).
  5. Memory loop: failed job → episode → later pass → committed provisional lesson + `related` edge (R1/A21) → next
     `ctx` retrieves it 1-hop → a batch of ≥5 verified jobs → `memory consolidate` emits a draft `SKILL.md`.
  6. SSE stream receives job events, and `merge --prune` stops cleanly at a conflict.
- Packaged check: `npm pack` → extract → `node dist/harness-cli.js init --dry-run` exits 0 (PRD TASK-01 oracle).
- `nim-skill deliver verify --map docs/features/nim-harness-map.md` with 5 edge proofs: network_drop (daemon gone →
  in-process fallback), timeout (job kill), state_desync (crash resume), boundary_input (cyclic/invalid DAG),
  rollback_failure (merge conflict leaves branch intact).

## Design revision R1 (2026-12-21, from source inspection of `src/knowledge/schema.ts`)

The plan proposed new `caused_by`/`fixed_by` relation kinds. Inspection shows v2 `lesson` records already encode the
causal chain: `episodeRefs` = the failing Task episode, `failureClass` + `trigger.errorCodes` = the Error,
`statement` + `verificationRefs` (episode + receiptHash) = the Fix proven by a passing episode. **No relation-enum change
and no schema migration.** The harness supplies a *deterministic* `synthesizeLessons` host adapter to the existing
`learn()` (provisional only, the `APPROVAL_REQUIRED` rule is untouched) plus a pinned v2 `related` relationship
`failed-episode → lesson`, so `graphQuery` reaches the Fix in 1 hop from the Task. Memory features require
`harness.knowledge.graph.enabled` + `learning.enabled`; when they are off the harness records nothing and says so
(`memory: "disabled"` in status).

**R1 as built (2026-12-21).** Three deviations, found by tests:
1. The lesson is committed through `store.commit` with the same validator, not through `learn()`. `learn()`'s
   packet is session-scoped, and a job pass/fail pair spans attempts. The lesson is still `provisional` and needs
   `memory approve`.
2. Evidence text is passed through `stripSecretValues` (in `security/secrets.ts`), which removes values and also
   breaks the `KEY: value` shape. Redacted `[REDACTED]` text still trips the store's secret-shape check. An episode's
   `evidence` must hold knowledge receipt hashes, so job episodes carry `[]`.
3. A provisional `related` edge is not graph-routable until approved. `assembleTurnContext` therefore adds a
   *causal* 1-hop: lessons whose `episodeRefs` cite a hit episode. Active graph neighbours are still added as before.

**Test isolation finding (2026-12-21).** The full suite failed only when `knowledge-graph-cli` e2e ran beside the
harness engine tests: every concurrent `memory` CLI launch timed out at 30 s.

Diagnosis:
- The stuck processes sat at `_dyld_start` with a 12 KB footprint, meaning they had never run any code.
- It reproduced outside the sandbox.
- A plain Node script calling `execFileSync('git')` in a loop also caused it, with no nim-skill code involved.
- A shell loop at a similar spawn rate (about 66 per second) did not cause it.

Conclusion: this is a Node and macOS process-launch interaction, not harness logic. Fix: `npm test` runs those two
spawn-heavy files in a second, serial pass. Product note: real jobs make sparse git calls. Only a tight
synchronous-spawn loop triggers this.

## NOT in scope (v1)

- Remote microVM execution (Vercel Sandbox / Firecracker): `remote` adapter is a typed stub returning
  `ISOLATION_UNAVAILABLE` + documented contract (tarball excl. `.git`, host-side credentials, egress allowlist).
- BullMQ/Redis, SQLite/FTS5, OTel/Langfuse/Phoenix exporters, checkpoint encryption, WebSocket PTY.
- Model-backed revalidation by default (host adapter command only, opt-in).
- `harness.yaml` (JSON block in `nim.json` instead).

## Failure modes & seams (feeds `deliver chaos`)

| Seam | Failure | Expected behavior |
|---|---|---|
| S1 transport (CLI↔harnessd) | socket missing / daemon dead / stale socket file | client falls back in-process; stale socket unlinked only if connect fails with ECONNREFUSED |
| S2 job process | timeout, SIGKILL, crash of scheduler | job → CANCELLED/FAILED with exit code + tail; re-run requeues RUNNING-with-dead-pid, skips PASSED with same specHash |
| S3 catalog state | concurrent schedulers on one batch | claim lock (`link` + pid liveness, shared with knowledge store); second scheduler exits `LOCKED` |
| S4 input boundary | cyclic DAG, unknown dep, duplicate ids, path traversal in allowedPaths/worktree | rejected by Zod + DAG validator before any spawn |
| S5 git mutation | merge conflict, dirty base, worktree add failure | merge stops at first conflict (`git merge --abort`), branch + worktree kept, `stoppedAt` reported |

## GSTACK REVIEW REPORT (autoplan eng phase, 2026-12-21)

**Coverage, stated honestly:** gstack `/autoplan` preamble ran (gstack 1.98, upgrade 1.113 available). The eng-phase
methodology ran with two voices: **Claude adversarial subagent = completed (VERDICT: FINDINGS)**; **Codex outside voice =
unavailable** (`MODEL_UNUSABLE`: catalog model `gpt-6-astra` unsupported on this ChatGPT account; repair:
`gstack-config set plan_review_tier smart`). The CEO and DX phases and the snapshot/gate tooling were **not run**. No score is claimed.

```
ENG DUAL VOICES — CONSENSUS TABLE:
  Dimension                           Claude   Codex  Consensus
  1. Architecture sound?               partial  N/A    N/A (single voice)
  2. Test coverage sufficient?         no       N/A    N/A
  3. Perf risks + budget/bench named?  partial  N/A    N/A
  4. Security threats covered?         no       N/A    N/A  ← single-voice CRITICAL findings flagged
  5. Error paths handled?              partial  N/A    N/A
  6. Deployment risk manageable?       partial  N/A    N/A
```

### Verified REALITY lines (spot-checked against source by the implementer)
- `defaultCommandRunner` = `spawnSync(cmd,{shell:true})`, no cwd/timeout/env (`enforcer/output-enforcer.ts:26`) → cannot gate a worktree.
- `isSecretField('FAKE_API_KEY') === false` (`security/secrets.ts:3`) → the env-leak oracle needs a wider credential-name pattern.
- Episode payload is `.strict()`; no jobId/batchId fields; id = hash(session, turn) (`knowledge/schema.ts:53`, `lifecycle.ts:12`).
- `learn()` only proposes; `graphQuery` hides provisional records unless `includeProvisional` (`learning.ts:138`, `graph.ts:18`).
- `consolidateMemory` needs ≥5 consecutive verified SUCCESS episodes of one taskId (`lifecycle.ts:52-57`).
- `filterErrors` returns '' when no marker (`logcompact/compact.ts:29`) → tail must fall back to last-N lines.
- Knowledge commit lock fails fast with `LOCKED` and has no waiting (`store.ts:184`).

### Accepted amendments (supersede the corresponding plan text above)
| # | Severity | Amendment |
|---|---|---|
| A1 | CRITICAL | Gate/revalidate verify runs via the worker's **async** process runner with `cwd=worktree`, timeout, scrubbed env. The enforcer's sync `defaultCommandRunner` is NOT used, though check results keep the enforcer's `CheckResult` shape. |
| A2 | High | One **batch owner lock** `{pid, host, startedAt}`. A scheduler whose owner pid is dead (`ESRCH`) or whose lock is past expiry is taken over automatically, with no manual `recover`. |
| A3 | High | State lives under `batches/<b>/jobs/<j>/`, never global. |
| A4 | High | `baseSha` (resolved) is hashed into `batch_id` and every `specHash`. A moved base ⇒ new batch, with no stale skip. |
| A5 | Medium | `harness ctx --session <id>` pins `{snapshotSequence, prefix bytes}` in `sessions/<id>.json`. The ×5 test commits an episode between calls. |
| A6/A9 | CRITICAL | Merge runs in a dedicated **integration worktree** (`nim/<batch>/integration`). Verify re-runs after every merge, and a failure triggers `reset --hard` to the prior head and a stop. The base branch fast-forwards only when the main checkout is clean; otherwise the integration branch is reported. |
| A7 | CRITICAL | All knowledge writes go through **one serialized writer** in the scheduler, with bounded retry on `LOCKED`/`CONFLICT`. |
| A8 | CRITICAL | `isolation:"local"` forces concurrency 1 (shared tree ⇒ per-job diff attribution undefined otherwise). |
| A10 | High | Each job spawns in its own **process group** (`detached`). Kill and timeout signal `-pgid` (SIGTERM, then SIGKILL after 2 s). State stores the pid. |
| A11 | High | Default socket = `os.tmpdir()/nimh-<sha8(root)>.sock` if its path is ≤100 bytes, else `/tmp/nimh-<sha8>.sock`. TCP fallback `127.0.0.1:<port>`. Windows named pipes are out of scope. |
| A12 | Medium | Branches use `nim/<batch>/<job>`. A re-run removes a stale non-DONE worktree before re-adding it. `worktree add` is serialized in the scheduler. `doctor` preflights git (detached HEAD, shallow). |
| A13 | Medium | A missing cost file counts as **unknown**, not $0. The batch reports `costUnknownJobs`, and the duration cap still applies. |
| A14 | Low | Episode `turnId = <jobId>.<attempt>`. `taskId = batchId` (the batch is the trajectory), `action = jobId`. |
| A15 | CRITICAL | Daemon auth uses a 0600 bearer token file `<stateDir>/daemon.token`, rejects a non-local `Host`, requires `application/json` on POST, and keeps the socket dir at 0700. |
| A16 | CRITICAL | The gate's file set comes from `git status --porcelain=v1 -z --untracked-files=all` (renames count both paths). Exactly that set is staged after the gate passes. |
| A17 | CRITICAL | The gate commits with `--no-verify -c core.hooksPath=/dev/null`, so no repo hooks run with the harness env. |
| A18 | High | Binary files are blocked unless `allowedBinary` globs list them. Symlinks whose target resolves outside the worktree are blocked. Text scan runs on file contents, not diff hunks. |
| A19 | High | `guard/credentials.ts` `isCredentialName` = `isSecretField` ∪ `api[_-]?key\|access[_-]?key\|credential\|client[_-]?secret\|auth`. Content scan adds AKIA, PEM private-key and JWT shapes. Raw `stdout/stderr.log` stay on local disk (0600) and are documented. Only the redacted tail reaches the agent. |
| A20 | Medium | `preCommitHash` binds `treeSha` (`git write-tree`) and `parentSha`. Verification checks `commit^{tree}` and `commit^`. The chain is tamper-evident only, because it is unsigned. |
| A21 | High | The deterministic lesson synthesizer's proposal is **committed as provisional** (cited, never `active`). `ctx` queries with `includeProvisional:true` and labels status. Skill drafts appear only when the existing ≥5-verified-success rule holds (a batch of ≥5 verified jobs). |
| A22 | High | `<50ms` is measured from engine `submit()` to the returned handle (in-process + daemon). `harness-cli.ts` lazy-imports its verbs. |

**Taste decision T1:** the reviewer suggested deferring the prefilter/router/refusal classifier. **Kept** (P1 completeness): each
is small, pure, and unit-tested, and the PRD names all three.

### Failure modes registry
| Failure | Detect | Handle | Critical gap? |
|---|---|---|---|
| Scheduler SIGKILL mid-batch | owner lock pid ESRCH | auto takeover; RUNNING jobs with dead pid → requeue attempt+1 | closed by A2 |
| Job grandchild orphan | process group | kill `-pgid` | closed by A10 |
| Out-of-scope/untracked/renamed file | porcelain status | BLOCKED (`scope`) | closed by A16 |
| Secret in file / env value leak | content + env scan | BLOCKED (`secrets`) | closed by A18/A19 |
| Hook injection via shared .git | — | hooks disabled on commit | closed by A17 |
| Post-merge break | verify after merge | reset + stop | closed by A9 |
| Concurrent memory writes | LOCKED/CONFLICT | single writer + retry | closed by A7 |
| Unauthenticated local HTTP | token/Host/CT | 401/403/415 | closed by A15 |
| Stale base | baseSha in ids | new batch | closed by A4 |
