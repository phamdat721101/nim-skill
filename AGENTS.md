# AGENTS.md — nim-skill orientation

`nim-skill` is an **agent-harness toolkit**. Every task an agent runs can pass through
`runHarnessed()`, which makes it reliable: guarded, error-recovered, monitored, and
output-verified-before-ship — **local-first** (zero network on the default path), MIT.

## The one function

```ts
import { runHarnessed } from 'nim-skill';

const result = await runHarnessed(skill, input, ctx);
// → { output, verified, heals, checks, trace }
```

Pipeline (each layer config-gated; disabled ⇒ byte-identical to a bare run):

```
① guard.validate(input)      Zod + agentjacking → throws GuardError
② guard.checkPolicy(ctx)     cost cap / rate / allowlist → throws GuardError
③ monitor.wrap(              trace {tokens,cost,latency,verify,heal,errorClass}
     errorHandler.run(         classify → retry/backoff/breaker/fallback/escalate
       skill.execute))
④ enforcer.verifyOrHeal      block-before-ship + bounded self-heal
⑤ return { output, verified, heals, checks, trace }
```

## Layout

- `src/harness/` — `runHarnessed()` core + shared types.
- `src/guard/` — validate + injection (agentjacking) + policy (cost/rate/allowlist) + v0.8 per-task budget (`budget.ts`, `ctx.budget`) + duration cap (cooperative `ctx.signal`, wired in `harness/runtime.ts`; `cli.run`'s `spawnSync` does NOT honor it — documented gap) + v0.9 `nim-propose` (`propose.ts` — pre-execute deny gate requiring an approved plan; `owner-profile.ts` — the "learn the owner" JSONL store + advisory scaffold pre-fill).
- `src/error-handler/` — classify + recover (retry/backoff/fallback/escalate) + circuit-breaker.
- `src/monitor/` — wrap + capture + pluggable sinks (console/file/sentry) + dashboard + token-ROI (`roi.ts`).
- `src/enforcer/` — output-enforcer verify-gate (nonempty/schema/math/json/test/lint/command) + compact heal-feedback.
- `src/context/` — U1 "see" verb: per-run token budget helper (`ctx.context`).
- `src/memory/` — U4 "remember" verb: content-hash verify-cache + priors (`ctx.memory`).
- `src/cache/` — v0.3 nim-cache: assembler + provider adapters + ROI meter (`ctx.cache`).
- `src/baseline/` — v0.4 nim-baseline: memory-file lint rules + scaffold (CLI-only, no `ctx` helper).
- `src/index-meter/` — v0.4 nim-index: tool-disclosure token/risk-band meter (CLI-only, no `ctx` helper).
- `src/profile/` — v0.4 nim-profile: model-tier detection + `applyProfile()` config resolver (library-only).
- `src/workspace/` — v0.5 nim-workspace: hook-native existence + identity + subject-matter + staleness gate (CLI-only + hook adapters, no `ctx` helper — runs OUTSIDE `runHarnessed()`).
- `src/lessons/` — v0.5 nim-lessons: auto-captured, queryable error/lesson log (`ctx.lessons` helper + CLI hook-native path).
- `src/workrule/` — v0.6 nim-workrule: the 6-rule self-check checklist + `.nim/agent-support-log.md` tracked-memory log (CLI-only, no `ctx` helper — a session-boundary self-check, same category as `nim-baseline`).
- `src/logcompact/` — v0.9 nim-logcompact: compresses raw subprocess/tool output before it reaches an agent's context (`ctx.logCompact` helper + `cli.run --logcompact`; cap/errors-only/incremental strategies).
- `src/jobs/` + `src/harnessd/` — v0.19 nim-harness: async job engine (catalog, DAG scheduler, process-group worker, worktree isolation, commit gate + receipts, merge queue, job memory) and the local daemon (unix socket/127.0.0.1, bearer token, SSE). CLI: `nim-skill harness <verb>` = `harness <verb>` (`src/cli/commands/harness.ts`); off unless `nim.json` has a `harnessd` block.
- `src/hook-adapters/` — per-host `PreToolUse` decision-shape adapters (Claude Code / Kiro CLI) shared by `nim-workspace` and `nim-lessons`.
- `src/serialize/` — U5b terminal-only token-optimized serialization (guardrailed).
- `src/tokens.ts` — single shared approximate token estimator.
- `src/config.ts` — Zod-validated `nim.json` loader (`resolveConfig`).
- `src/cli.ts` — `nim-skill run|enforce|monitor|add`.
- other `skills/nim-*/SKILL.md` — skill manifests that need the CLI; `metadata.internal: true` hides them from `npx skills add`.
- `skills/nim-skill/` — self-contained skill (own script, no CLI). The folder is also a Claude plugin. ClawHub rejects skills that contain a plugin manifest, so publish a copy with only `SKILL.md` and `scripts/` there.

## Principles

1. Author writes only `execute()`; the harness supplies the rest.
2. Enforce, don't instruct — verification runs inside the runtime; strict mode blocks output that fails its checks.
3. Local-first — externals (Sentry) are opt-in with graceful no-op fallback.
4. Config-gated no-op passthrough — every layer off ⇒ bare run (rollback contract).
5. SOLID, small files, no duplication (shared code is imported, never copied).
