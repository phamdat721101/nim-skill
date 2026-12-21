# 31 — Tasks — nim-harness (async harness API)

Each task is TDD: red test → code → `npx tsc --noEmit` + the task's vitest file green → next task.
Rollback contract per task: no `harnessd` block in nim.json ⇒ every pre-existing test stays byte-identical.

| ID | Scope | Oracle (must exit 0) |
|---|---|---|
| T1 | `src/jobs/schema.ts` (HarnessdConfig, JobSpec, BatchSpec, JobState, JobEvent, Receipt; `canonicalJson`, `jobIdFor`, `batchIdFor`, `validateDag`), `src/jobs/catalog.ts` (atomic state writes, events.jsonl append, claim lock), `src/security/file-lock.ts` (extracted pid-liveness lock; knowledge store re-imports), `config.ts` `harnessd` key + `loadHarnessdJson` | `tests/harness-schema.test.ts`, `tests/harness-catalog.test.ts`, existing `tests/knowledge*.test.ts` |
| T2 | `src/jobs/isolation.ts` (`local`, `git-worktree`, `remote` stub), `src/jobs/worker.ts` (async spawn, timeout→SIGTERM→SIGKILL, logs, `tail` via logcompact errors-only, cost file) | `tests/harness-worker.test.ts` |
| T3 | `src/jobs/scheduler.ts` (topo order, concurrency, deps-failed → BLOCKED, resume-skip, dead-pid requeue, batch budget PAUSED, transient retry via `run()`), `src/jobs/prefilter.ts`, `src/jobs/router.ts` | `tests/harness-scheduler.test.ts` |
| T4 | `src/guard/{scope,refusal,credentials}.ts`, `src/jobs/{gate,receipt,merge}.ts`, revalidate in `engine.ts` | `tests/harness-gate.test.ts` (out-of-scope, leaked env, failing verify blocked; trailer == preCommitHash) |
| T5 | `src/jobs/engine.ts` façade, `src/harnessd/{server,client}.ts` (unix socket / 127.0.0.1, SSE), `src/cli/commands/harness.ts`, `src/harness-cli.ts`, `package.json` bin | `tests/harness-daemon.test.ts`, `node dist/harness-cli.js init --dry-run` |
| T6 | `assembleTurnContext` in `src/knowledge/context.ts`; `harness ctx` | prefix hash identical ×5, tail ≤400 tokens |
| T7 | `src/jobs/memory.ts` (episode capture, deterministic lesson synthesizer via `learn()`, `graduationCandidates`, consolidate job) | `tests/harness-memory.test.ts` (fail → lesson → 1-hop ctx → draft SKILL.md) |
| T8 | `skills/nim-harness/SKILL.md`, `src/install.ts`, `src/index.ts`, schema gen, README/CHANGELOG/AGENTS/SKILL.md, version 0.19.0 | full `npm test`, `npm run build`, `tests/e2e/harness-cli.test.ts`, packed-tarball smoke |
| T9 | `docs/features/nim-harness-map.md` System Map Done + 5 edge proofs | `nim-skill deliver verify --map docs/features/nim-harness-map.md` |
