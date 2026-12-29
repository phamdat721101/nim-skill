---
name: nim-harness
description: |
  One-bash-line async job API: run DAGs in git worktrees, poll compact status,
  gate commits (scope, secrets, verify exit 0) with receipts, merge, learn.
version: 0.19.1
author: phamdat721101 (PhamDat / @nxNim9)
license: MIT
tier: primitive
parent: nim-skill
when_to_use: |
  - Replace many granular agent tools with one `harness <verb>` bash line.
  - Run independent tasks in parallel, isolated worktrees without blocking the agent.
  - Commit agent changes only after a deterministic gate passes, with an auditable receipt.
install: "clone the repo, run npm install && npm link in it, then: nim-skill add nim-harness"
metadata:
  internal: true
---

# nim-harness

Model proposes → harness executes async → deterministic gate commits → receipt proves it.
Local-first: no outbound network, no new dependencies. Off unless `nim.json` has a `harnessd` block.

**Setup check (agent):** if `command -v harness` fails, the skill was installed without its CLI (e.g. via
`npx skills add`). Install it once: clone
https://github.com/phamdat721101/nim-skill, run `npm install && npm link` in it, then run `harness init`.

## The loop (one bash line each)

```bash
harness init                                   # writes nim.json#harnessd, prints this file's path
harness run --async --dag .harness/tasks.dag.json  # → {"batch_id":"b_…","jobs":[…],"status":"RUNNING"}
harness status b_1234abcd --wait 10s           # → {"batch_id":…,"j_auth":"PASSED","j_api":"RUNNING(42%)"}
harness tail --job j_api --lines 15            # exit code + last 15 lines, errors-only, redacted
harness commit --job j_auth --msg "feat(auth): refresh token"   # exit 1 + failed checks when blocked
harness revalidate --batch b_1234abcd          # independent re-verify in a fresh worktree
harness merge --batch b_1234abcd --prune       # integration worktree, verify after each merge
harness ctx "auth middleware" --files src/auth.ts --format xml --session s1  # ≤400 tokens
harness memory consolidate --session b_1234abcd   # draft SKILL.md from ≥5 verified jobs
harness serve                                  # optional local daemon (socket, bearer token, SSE)
```

Same commands as `nim-skill harness <verb>`. Re-running `run` with the same DAG and base
resumes: done jobs are skipped, interrupted or failed jobs are requeued.

## DAG file

```json
{ "version": 1, "base": "HEAD", "concurrency": 4, "maxCostUsd": 10, "maxDurationMs": 7200000,
  "jobs": [
    { "id": "auth", "shell": "my-agent fix auth", "kind": "agent", "allowedPaths": ["src/auth/**"], "verify": ["pnpm tsc --noEmit"] },
    { "id": "docs", "argv": ["node", "gen-docs.js"], "dependsOn": ["auth"], "allowedPaths": ["docs/**"] }
  ] }
```

Jobs get `NIM_JOB_ID`, `NIM_BATCH_ID`, `NIM_JOB_ATTEMPT`, `NIM_MODEL_TIER`, `NIM_MODEL`,
`NIM_JOB_FILES`, `NIM_JOB_COST_FILE` (write `{"usd":…,"tokens":…}`) and `NIM_JOB_PROGRESS_FILE`
(write `0-100`). Credential-named variables (`*_TOKEN`, `*_API_KEY`, `*SECRET*`…) are never passed.

## Config (`nim.json` → `harnessd`)

```jsonc
{ "harnessd": {
    "isolation": "git-worktree",          // local | git-worktree | remote (stub)
    "maxParallelJobs": 4, "tailLines": 15, "defaultTimeoutMs": 600000,
    "verificationCommands": ["pnpm tsc --noEmit", "pnpm test --run"],
    "guards": { "enforcePathScope": true, "blockSecrets": true, "requireExitZero": true,
                "refusalClassifier": true, "revalidate": { "enabled": true }, "envPassthrough": [] },
    "memory": { "captureEpisodes": true, "graduationThreshold": 5 } } }
```

Memory features use `harness.knowledge` (enable `graph` + `learning` for lessons). Lessons are
always committed **provisional**; approve with `nim-skill memory approve`.

## Guarantees and limits

- Gate: changed files (incl. untracked, renames as two paths) ⊆ `allowedPaths`; no secret
  shapes, binaries, escaping symlinks or host credential values; verify commands exit 0 in the
  worktree; commit runs with hooks disabled; receipt binds tree + parent; trailer `Nim-Receipt`.
- The gate blocks a job that skips, deletes or redefines its own tests or check commands. Set
  `"mayChangeChecks": true` on the job when you expect that; the receipt still lists the changes.
- With `requireExitZero` on, a job with no verify command cannot be committed.
- An agent job that exits 0 with no output and no changed files is `FAILED`.
- `local` isolation runs one job at a time and cannot be committed by the gate.
- Raw `stdout.log`/`stderr.log` stay on local disk (0600) under `.nim/harness/`; only redacted tails surface.
- Remote sandboxes, OTel export and checkpoint encryption are not in v1.
