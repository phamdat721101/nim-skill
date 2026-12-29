# Changelog

All notable changes to `nim-skill`. Format loosely follows Keep-a-Changelog;
every layer is additive + config-gated (absent/`false` ⇒ byte-identical bare run).

## [Unreleased]

### Fixed

- `verify.mjs` printed `VERIFIED` when no test ran or every test was skipped. It now prints `NO CHECKS` (exit 2).
- The `nim-harness` commit gate signed receipts for jobs that skipped, deleted or redefined their own tests, and for jobs with no verification command. Both are now blocked. Set `mayChangeChecks: true` on a job, or `guards.requireExitZero: false`, to allow them.
- An agent job that exits 0 with no output and no changed files is now `FAILED`, not `PASSED`.
- `.anthropic-skills.yaml` said 0.15.0, and both manifests missed `nim-architect`, `nim-auditor` and `nim-harness`. A test keeps them in step.
- `npm test` now runs `tests/check-integrity.test.ts` and `tests/nim-skill-verify.test.ts` in the serial pass. Run in parallel, their process launches made unrelated CLI tests time out on macOS.

### Added

- `verify.mjs`: `NEEDS REVIEW` (exit 3), `--base <ref>`, and `audit`, which compares without running a command.
- `harness doctor` warns that `egressAllowlist` is not enforced for local jobs.
- CI, with the auditor taken from the base branch.

### Changed

- The umbrella `SKILL.md` moved from the repo root to `skills/nim-toolkit/` and is now named `nim-toolkit`. A root `SKILL.md` made `npx skills add` copy the whole repo and hide every other skill.
- Skills that need the `nim-skill` CLI are marked `metadata.internal: true`, so `npx skills add` offers only skills that work alone. `nim-skill install` still installs all of them.
- README: the GitHub-based npm install commands are replaced. They failed on npm 10 and 11, and npm 12 refuses git packages.

### Added

- **`nim-skill` skill**: a self-contained skill (new content under this name) that runs the project's real checks before an agent reports work as finished. It flags passes that went stale and runs with zero tests. One zero-dependency script; the folder is also a Claude plugin.

- **`examples/xrpl-solver-guard`**: a recipe for agents that work on XRPL solvers or trading bots. It reuses the strict-auditor hooks profile (the 4th identical failing command in a session is denied) and ships five seed lessons. They cover sequence races, `submitAndWait` false expiry (theahaco/xrpl.js#16), Batch duplicate sequences (XRPLF/xrpld#6926), same-code different-issuer tokens (hummingbot#8463) and partial payments. The README shows pairing with nim-team's sim guard. It also notes that rippled's `simulate` returns `notImpl` for Batch, and that no result-code classifier exists yet. Covered by `tests/xrpl-solver-guard.test.ts`. No network and no new dependencies.
- **`examples/clay-guard` verified on a live Clay workspace** (clay CLI 1.33.0, 2026-12-21). `check-workflow.mjs --workflow <id>` reads the graph and every node through the signed-in `clay` CLI, because `graph get --mode full` omits `inputSchema`. It warns on inputs with no `sourceNodeId`, since deleting a node now silently drops downstream pins (#21). Fixtures use Clay's real shape (`nodes[].inputSchema.properties.<input>.{sourceNodeId, sourcePath}`) and include a real read.
- **`examples/clay-guard`**: a recipe for agents that drive Clay through its agent plugin. It ships a hooks profile with the strict auditor, so the 4th identical failing `clay` call in a session is denied, which caps billed retries at 3. It also ships five seed lessons from clay-run/agent-plugins issues #18–#21 and #23, and `check-workflow.mjs`, a zero-dependency check that fails exported workflows with dangling `sourceNodeId` pins or `$.toolResult` source paths. Covered by `tests/clay-guard.test.ts`. No network and no new dependencies.

## [0.19.1] — 2026-12-21 · hooks no-op without nim.json

### Fixed

- **`hooks dispatch` is now a silent no-op in a repo without `nim.json`.** Before this fix it fell back to the default profile there: it injected the nim-skill prompt at every session start and wrote `.nim/auditor/` into repos that had never opted in. That contradicted the "missing config remains a no-op" promise below. A `nim.json` without a `hooks` block still opts the repo in with the default profile, so existing workspaces are unaffected. Covered by `tests/e2e/hooks-cli.test.ts`.

## [0.19.0] — nim-harness: unified async harness API (PRD 31)

### Added

- **`nim-harness`** — `harness <verb>` (also `nim-skill harness <verb>`): `init`, `run --async --dag|--cmd`, `status [--wait]`, `tail`, `commit`, `revalidate`, `merge [--prune]`, `export`, `ctx`, `memory consolidate|ingest`, `events`, `serve`, `doctor`. One JSON line per call; exit 0 ok · 1 blocked/failed · 2 usage/config.
- **Job engine (`src/jobs/`)** — file-backed resumable catalog under `.nim/harness/`, DAG scheduler with concurrency, dependency blocking, batch cost/duration pause, one transient retry, and automatic takeover of a dead scheduler (orphaned process groups killed, finished jobs skipped). Each job runs in its own process group and, with `isolation: "git-worktree"`, its own worktree on `nim/<batch>/<job>`.
- **Commit gate + receipts** — scope (untracked and renamed paths included), secret shapes, binaries, escaping symlinks, leaked host credential values, refusal, and verify commands (exit 0, run in the worktree) must all pass; commits run hook-free with a `Nim-Receipt` trailer, and receipts are hash-chained and bound to tree and parent.
- **Merge queue** — sequential merges in an integration worktree with verify after each merge and rollback on conflict or failure; fast-forward only onto a clean checkout.
- **`harnessd`** — optional local daemon on a short per-repo unix socket or `127.0.0.1:<port>`: 0600 bearer token, local Host only, JSON-only POST, SSE event stream; the CLI falls back in-process when no daemon answers.
- **Job memory** — episodes per attempt; a fail→pass pair proposes a cited **provisional** lesson plus a pinned edge; `harness ctx` returns a ≤400-token `<context>` tail over a session-pinned prefix; `memory consolidate` drafts a SKILL.md from ≥5 verified jobs.

### Changed

- Shared `security/file-lock.ts` (`isPidAlive`, stale-lock takeover) now backs the knowledge store's writer recovery.
- `npm test` runs in two passes. The spawn-heavy `tests/harness-engine.test.ts` and `tests/e2e/harness-cli.test.ts` now run serially after the rest. On macOS with Node v23.6, a tight `execFileSync` loop in one Node process held concurrently launched `node` processes at `_dyld_start` for more than 30 s. The control experiments are recorded in PRD 31. A shell loop at the same spawn rate did not cause it.
- Version synced to 0.19.0 across `package.json`, root `SKILL.md` (was 0.17.0) and `clawhub.toml` (was 0.15.0).

## [Unreleased] — v0.17 default hooks, `nim-auditor`, `nim-throttle`, and `nim-deliver`

### Added

- **`nim-auditor` / default hooks** — local lifecycle dispatch for Claude Code, Codex, Kiro CLI, and Cursor; bounded BM25 recall over support logs and lessons; redacted task-local failure fingerprints; fourth-attempt preflight denial after three matching failures; and a structured alternative-action replan command. Missing config remains a no-op for existing projects.

- **`nim-throttle`** (PRD 26/27) — `TrajectoryGate` step-ceiling (default 20,
  warning at 18) with a forced 3-line checkpoint handoff to
  `docs/state/active_session.md`; a read-slicer that blocks unsliced reads
  over `maxFileLineRead` (default 200) with a concrete suggested range; a
  test-command interceptor that routes noisy build/test output through the
  existing `nim-logcompact` errors-only strategy (`nim-skill run ... --throttle`);
  and a `nim-skill monitor --tokens` dashboard ranking tasks by cache-read
  volume, cache-hit %, and USD cost. Additive-only: a new `throttle` block in
  `nim.json` (absent/`false` ⇒ byte-identical no-op) and a new `throttle`
  field on `TraceRecord`. New hook-decision functions in `src/hooks/pre-tool.ts`
  are siblings to the existing Claude Code/Kiro CLI adapters — those two files
  are unmodified. Not yet installable as a standalone skill (no
  `skills/nim-throttle/SKILL.md` manifest yet); use directly via this repo's
  CLI. See [`docs/share-nim-throttle-large-project-workflow.md`](./docs/share-nim-throttle-large-project-workflow.md).
- `nim-skill deliver map|chaos|verify`: dependency-free fenced-JSON System Maps,
  five deterministic seam-anchored failure vectors, strict per-edge local proof,
  structured seam-log checks, and verified three-line handoff output.
- Optional `workspace.deliver.e2e` strict hook gate. It is disabled by default and
  blocks configured feature-code paths until the configured System Map is approved.

### Changed

- The v0.15 E2E workflow extends `nim-deliver`; it does not introduce a parallel
  primitive, CLI namespace, YAML parser, or generic regex-only coverage check.

## [0.14.0] — 2026-08-23 · Distillation, Recall Search, and Global Memory

### Added

- **`nim-search`** — deterministic BM25 recall over pure, header-aware Markdown chunks, with runtime helper and CLI file search.
- **`nim-compact`** — strict local candidate validation and atomic sibling distilled artifacts; append-only sources are never modified.
- **`nim-globalmem`** — read-only SHA-256 drift audits for explicitly declared local memory copies; no merge or sync behavior.
- **`nim-logcompact` artifact pointers** — opt-in content-addressed raw-log artifacts when compaction truncates output.

## [0.11.0] — 2026-08-18 · Ground-Truth Discipline

### Added

- **Costed-action gate** — `harness.guard.costGate` checks recent local
  `wasted_spend` lessons before a declared `ctx.costedAction` executes.
  Strict mode blocks; warn mode surfaces the match and continues. Lesson rows
  now support stable action keys, outcome, and recorded cost.
- **Evidence verification** — the opt-in `evidence` enforcer strategy requires
  a claim and an evidence object with an independent non-empty source.
- **Ambiguous-error diagnosis** — configured expected-error patterns classify
  unexpected failures as `ambiguous`; an optional, one-shot skill diagnosis
  probe can reclassify before normal recovery decisions are applied.
- **Resolution-labelled workrule logs** — new entries render FIX, WORKAROUND,
  or MITIGATION labels. The CLI warns when the label is omitted during the
  v0.11 migration; legacy rows remain readable.

## [0.9.0] — 2026-08-11 · `nim-logcompact` + `nim-propose`

### Added

- **`nim-logcompact`** — compresses raw subprocess/tool output (stdout/
  stderr, log tails) before it reaches an agent's context. Three strategies:
  `cap` (line-truncate), `errors-only` (default — keep error-marker lines
  + surrounding context, drop the rest), `incremental` (total-line-count +
  head/tail summary for very large output). `escalateOnEmpty` (default
  `true`) falls back to a capped-but-unfiltered slice rather than silently
  hiding a real failure buried outside the error-context window. Grounded
  in a measured 60-96% shell/log token-cost reduction (bswen.com,
  2026-03-02). New `harness.logCompact` config block + injected
  `ctx.logCompact` helper (nested under `harness`, same category as
  `cache`/`context`/`memory`/`lessons`); wired into `nim-skill run
  --logcompact` (compacts stdout/stderr BEFORE the enforcer's check, so
  `--enforce` verifies the exact text a caller receives); new
  `TraceRecord.logCompact` (additive) + `nim-skill monitor --logcompact`
  dashboard view.
- **`nim-propose`** — extends `nim-guard` with a pre-execute deny gate
  requiring an explicit, approved plan document before a task runs (new
  `harness.guard.propose` block: `require`/`approvalTtlMs`/`proposalsDir`;
  new `GuardReason: 'proposal_required'`). Checked FIRST in
  `checkPolicy()`, before cost/rate/budget (deterministic ordering,
  regression-tested). `nim-skill propose "<description>"` scaffolds a
  content-hash-keyed plan doc (`.nim/proposals/<hash>.md`); `nim-skill
  propose --approve <id>` stamps an `approved: <ISO date>` line the guard
  checks against (TTL-checked, default 24h). Includes an owner-profile
  learning store (`.nim/owner-profile.jsonl`, reusing `nim-lessons`' exact
  file-backed JSONL shape) that advisory-pre-fills a new proposal's
  sections toward patterns an owner has consistently kept for
  similarly-shaped past tasks (deterministic head-noun keyword grouping,
  not semantic/embedding-based) — never emits the `approved:` line itself,
  so the approval pause is never bypassed. New `TraceRecord.proposal`
  (additive) + `nim-skill monitor --propose` dashboard view.
- Both primitives grounded in `docs/token-skill.json`'s two agent-skill
  ideas, redesigned to fit nim-skill's existing config-gated primitive
  architecture (UI-theming language from the source doc dropped as out of
  scope for a CLI harness library, per explicit owner decision). Full
  design record: `docs/prd/15-master-prd-v09-nim-logcompact-nim-propose.md`.
- Three genuine bugs found and fixed during implementation (all recorded
  in `.nim/agent-learnings.md`): (1) a new additive `TraceRecord` field
  must also be added to `monitor/wrap.ts`'s `TraceFields`/`buildTrace()`
  explicit whitelist, not just `harness/types.ts` — missed once, fixed,
  then correctly applied on the next occurrence; (2) `ctx.logCompact`'s
  original "last call wins" tracking silently zeroed out a meaningful
  result when a skill called `compact()` more than once per run (`cli.run`
  compacting stdout then stderr) — fixed to accumulate totals across all
  calls in a run; (3) an e2e test writing a guard-gated `nim.json` to the
  shared repo-root cwd leaked into a concurrently-running sibling e2e
  file's CLI spawns — fixed by isolating that test to a dedicated scratch
  cwd.
- 333 tests pass (was 284 before this release; +49 new across
  `tests/logcompact.test.ts`, `tests/propose.test.ts`,
  `tests/owner-profile.test.ts`, extended `harness`/`dashboard-views`/
  `config` tests, and two new e2e files), `tsc --noEmit` clean.

## [Unreleased] — v0.7 `nim-search` (docs-only PRD, awaiting approval)

- Master PRD for `nim-search` — a call-time tool filter that is `nim-index`'s
  missing runtime half: `nim-index measure` reports the standing MCP/skill
  disclosure tax; `nim-search` gives an agent (via CLI or an injected
  `ctx.search` helper) a way to filter that same manifest live, per query,
  at a detail level (`name` / `name+description` / `full`) — BM25-style
  lexical scoring, zero network, zero vector DB. Grounded in 5 dated 2026
  sources (Anthropic's Nov 2025 code-execution-with-MCP post + an
  independent replication + arXiv 2605.15184 + stackone.com + MDPI). Gstack
  15-frame score 38/42 on 14 relevant frames (F13 n/a); pre-mortem weighted
  ≈3.5/15 (below the 6/15 ship-it threshold). **No runtime code shipped
  yet** — docs-only in `docs/prd/13-master-prd-v07-nim-search.md`, same
  approval gate as every prior PRD.

## [0.6.0] — 2026-07-20 · `nim-workrule` (agent self-check + tracked memory)

### Added
- **`nim-workrule`** — the 6-rule working checklist an agent self-checks
  against ITS OWN editing behavior (not the content it produces — that's
  `nim-baseline`'s job): clean/simple/SOLID (WR-01), no repeated mistakes
  across modules (WR-02), essential files only (WR-03), partial reads +
  no new files unless essential (WR-04), high quality/performance/simple-
  to-deploy (WR-05), and tracked memory of which primitive helped a task
  and by how much (WR-06). `workrule` top-level `nim.json` block, sibling
  of `harness`/`baseline`/`profile`/`workspace`. WR-01 through WR-05 are
  advisory self-check questions only (no automated linter — no cited
  threshold exists for code-structure judgments the way `nim-index` has
  cited tool-count bands); WR-06 has a concrete artifact:
  `.nim/agent-support-log.md` (gitignored markdown log, one row per
  primitive-assisted moment, appended via `nim-skill workrule log`).
  `nim-skill workrule check|log|history`.
- Fixed pre-existing version drift across `package.json`, root `SKILL.md`
  (`sub_skills` was missing `nim-workspace`/`nim-lessons` entirely),
  `.anthropic-skills.yaml`, and `clawhub.toml` — all four now correctly
  list all 12 primitives at 0.6.0 (they had silently stopped being updated
  when `nim-workspace`/`nim-lessons` shipped at 0.5.0).
- `schema/workrule-config.json`. 249 tests pass (was 173 → +76 across
  0.5.0's unreleased workspace/lessons work + this release's 7 new tests),
  `tsc --noEmit` clean.

## [0.5.0] — 2026-07-18 · `nim-workspace` + `nim-lessons`

### Added
- **`nim-workspace`** — hook-native existence + identity + subject-matter +
  staleness gate for a proposed Write/Edit (`workspace` top-level
  `nim.json` block). Deterministic glob/grep/regex/mtime checks only, no
  LLM call, no network. Runs OUTSIDE `runHarnessed()` — gates a raw tool
  call before a skill even runs. `nim-skill workspace check|audit|hook`;
  dual hook adapters emit ready-to-paste Claude Code / Kiro CLI decision
  JSON from a `PreToolUse` payload on stdin. Advisory (`mode:'warn'`) by
  default; only an explicit `mode:'strict'` opt-in ever hard-blocks.
- **`nim-lessons`** — auto-captured, queryable error/lesson log (`ctx.lessons`
  runtime helper, nested under `harness`, plus a standalone
  `nim-skill lessons capture|check|list` CLI path for raw tool calls that
  never go through `runHarnessed()`). Answers "has a similarly-shaped
  action previously failed, for a reason that generalizes beyond this
  one output's content?" — deterministic shape-match (glob + literal
  equality), not semantic search. `TraceRecord.lessonsMatch` (additive,
  optional).
- Dual hook-adapter layer (`src/hook-adapters/`) shared by both primitives.

## [0.4.0] — 2026-07-16 · `nim-baseline` + `nim-index` + `nim-profile`

### Added
- **`nim-baseline`** — memory-file scaffold + lint + audit (`baseline` top-level `nim.json`
  block, sibling of `harness`). Six rules (`BL-LEN`, `BL-BUDGET`, `BL-DERIVABLE`,
  `BL-LINTABLE`, `BL-TASKSPECIFIC`, `BL-PROGRESSIVE`/`BL-EMPTYFOLDER`), advisory by default;
  only `BL-LEN` can hard-block. `nim-skill baseline lint|scaffold|audit`. Composes with the
  existing enforcer `command` strategy to make a bloated memory file CI-blocking with zero
  new runtime surface.
- **`nim-index`** — tool/skill disclosure-tax meter (`index` top-level `nim.json` block).
  Reuses `estimateTokensOf` (no new estimator); reports a cited accuracy-risk band
  (low-risk/watch/elevated-risk/high-risk) from a lookup table, not a fitted curve; flags
  cache-fragile (volatile) tool descriptions. `nim-skill index measure|trim` — `trim` never
  writes without explicit `--write`. `TraceRecord.disclosure` (additive, optional).
- **`nim-profile`** — model-tier detection + per-tier harness config resolution (`profile`
  top-level `nim.json` block). Three built-in tiers (`frontier` no-op,
  `open-weight-verified` +1 `maxHeals`, `open-weight-untested` tightens
  `enforcer.mode`/`guard.injection`/`circuitBreaker.failN`) — absolute never-loosen
  invariant. `applyProfile()` composes *around* `runHarnessed()`, never adds a 6th pipeline
  step. `nim-skill profile detect|show` (inspection-only). `TraceRecord.profileTier`
  (additive, optional).
- `schema/baseline-config.json`, `schema/index-config.json`, `schema/profile-config.json`.
- Grounded in tianpan.co (2026-02-14 + 2026-05-13) and Tessl.io (2026-06-18); full PRD in
  `docs/prd/12-final-prd-v04.md` (supersedes `06`/`10`/`11`, which remain as historical
  record). 173 tests pass (was 121 → +52), `tsc --noEmit` clean.

## [Unreleased] — v0.4 PRD package (docs-only, awaiting approval) — superseded by 0.4.0 above

- **2026-07-16** — Full PRD package for Phase P4: three new primitives —
  `nim-baseline` (memory-file scaffold + lint against the "would removing
  this line cause a mistake" test, mandatory progressive-disclosure
  structure), `nim-index` (MCP/skill tool-disclosure token-tax meter +
  cited accuracy-risk bands + selective-disclosure trim), `nim-profile`
  (declared/heuristic model-tier detection + per-tier `HarnessConfig`
  tightening, never-loosen invariant). Grounded in dated external research
  (tianpan.co 2026-02-14 + 2026-05-13; Tessl.io 2026-06-18) and Gstack
  (Garry Tan) 15-frame review scoring the rolled-up project at 44/45 (up
  from 41/45), pre-mortem weighted ≈3.8/15 (below the 6/15 ship-it
  threshold). **No runtime code shipped yet** — docs-only in
  `docs/prd/05-gstack-v04-baseline-consistency.md` through
  `docs/prd/11-pre-mortem-v04.md`, same approval gate as the original
  `00-master-prd.md`. See `docs/prd/06-master-prd-v04.md` for the full
  problem statement and `docs/prd/10-tasks-and-roadmap-v04.md` for the
  20-task, ~64h execution plan (P4-01 through P4-20).

## [0.3.0] — 2026-07-14 · `nim-cache` (provider-agnostic context caching)

### Added
- **`nim-cache`** — 5th token-efficiency layer (`harness.cache`). Cache-aware prompt
  assembly (stable content first as a reusable prefix, variable input last) + per-provider
  cache directives + a cache-ROI meter that proves tokens/dollars saved.
  - `ctx.cache.assemble(static, dynamic)` — prefix-first ordering, min-token floor gate,
    explicit markers where supported (Lever 2); `strategy:'prefix'` (default) is safe everywhere.
  - `ctx.cache.record(usage)` — folds the provider's cache-hit fields into `trace.cache`.
  - Provider adapters (one file, ~3 real code paths): Anthropic (+ MiniMax), Qwen, Gemini,
    implicit (OpenAI/GLM/DeepSeek); `provider:'auto'` detects from base-url/model; unknown
    fields degrade to 0-saved (`known:false`) instead of crashing.
  - **Break-even honesty**: `breakEvenOk=false` warns when reads/write < ~2; prices are
    estimates, user-overridable via `cache.prices`.
- `nim-skill monitor --cache` — hit-rate, tokens/dollars saved, break-even warnings.
- `schema/harness-config.json` + `examples/nim.cache.json` cover the full config surface.

## [0.2.1] — 2026-07-14 · isolation + memory + compact feedback

### Added
- **U2 execution isolation** (`harness.execution.isolate`) — run `execute` + heal retries
  against a cloned ctx so intermediate/retry state never leaks to the caller.
- **U4 `nim-memory-lite`** (`harness.memory`) — content-hash verify-result cache (skip
  re-verifying an unchanged output) + episodic priors; local JSONL, TTL'd, zero-network.
- **U5a compact heal-feedback** (`enforcer.healFeedback:'minimal'`) — structured
  `{rejected:[{strategy,reason}]}` instead of a prose dump.
- **U5b terminal-only serialization** (`toTerminal`) — TOON/TRON for one-shot terminal
  payloads only, enforced by `assertTerminal()` (JSON stays default mid-loop).

## [0.2.0] — 2026-07-13 · the "see" verb + token-ROI

### Added
- **U1 `nim-context`** (`harness.context`) — per-run token budget (`onExceed:
  warn|compact|block`), progressive disclosure, and `install --lean`.
- **U3 token-ROI accounting** (`monitor.tokenAccounting`) — measures tokens saved by
  guard denial / permanent-error classification / blocked-bad-output, emits
  `netTokens` (net-negative = savings). `nim-skill monitor --savings`.
- Shared approximate token estimator (`src/tokens.ts`).

## [0.1.0] — 2026-07-12 · reliability trio

### Added
- `runHarnessed()` core + `nim-guard`, `nim-error-handler`, `nim-monitor`, `nim-enforcer`.
- Config-gated `nim.json`; disabled layer ⇒ byte-identical bare run (rollback contract).
