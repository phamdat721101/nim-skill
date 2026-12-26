---
name: nim-toolkit
description: |
  Local-first, host-portable agent-harness toolkit. Wrap any agent task in
  runHarnessed() to make it reliable: guarded (agentjacking + cost/rate/allowlist),
  error-recovered (classify → retry/backoff/circuit-breaker/fallback/escalate),
  monitored (traces), and output-verified-before-ship (strict mode blocks failures). Also ships
  hook-native workspace/lessons/workrule primitives that run OUTSIDE
  runHarnessed(), gating a proposed Write/Edit before it lands, plus v0.9
  nim-logcompact (subprocess output compaction) and nim-propose (a plan-first
  approval gate on nim-guard with owner-profile learning), local memory search,
  safe distillation, and read-only global-memory drift checks. Composes 21
  installable primitives. Zero network on the default path. MIT.
version: 0.19.1
author: phamdat721101 (PhamDat / @nxNim9)
license: MIT
tier: meta
homepage: https://github.com/phamdat721101/nim-skill
install: "clone the repo, run npm install && npm link in it, then: nim-skill install"
when_to_use: |
  - Make an agent task reliable: verify output before ship, recover errors, guard inputs.
  - Cut token cost: context budget, verify/priors cache, provider prompt-caching.
  - Lint a memory file, meter a tool-disclosure tax, tighten config for a weaker model tier.
  - Gate a proposed Write/Edit against workspace identity/existence + a working-rule self-check.
  - Start any repository with a three-tier constitution, feature briefs, and append-only working handoffs.
  - Interrogate a builder's design plan (x402/xls65/custom) and compile an enforcer-verified PRD.
  - Add drop-in reliability without rewriting your agent into a framework.
  - Keywords: harness, verify output, block bad output, retry, circuit breaker, cost cap, agentjacking, context caching, token savings, memory-file lint, tool-disclosure tax, model tier, workspace guard, working rule, grill interrogation, PRD compile.
schema:
  harness_config: ./schema/harness-config.json
  trace: ./schema/trace.json
  verify_result: ./schema/verify-result.json
  classified_error: ./schema/classified-error.json
  baseline_config: ./schema/baseline-config.json
  index_config: ./schema/index-config.json
  profile_config: ./schema/profile-config.json
  workrule_config: ./schema/workrule-config.json
test_invocations: ./tests/e2e/dogfood.test.ts
companion_publish:
  - clawhub
  - anthropic-skills-registry
  - npm
side_effects:
  - "Reads nim.json (harness config + baseline/profile/workspace/workrule blocks) from the project root when present"
  - "Writes trace JSONL to .nim/traces.jsonl when the file exporter is enabled"
  - "Writes lesson JSONL to .nim/lessons.jsonl when harness.lessons is configured"
  - "Writes the agent-support markdown log to .nim/agent-support-log.md when `nim-skill workrule log` runs"
  - "Reads/writes proposal markdown files under .nim/proposals when guard.propose is configured or `nim-skill propose` runs"
  - "Writes owner-profile JSONL to .nim/owner-profile.jsonl when a proposal is approved"
  - "Reads/writes grill session JSONL under .nim/grill/ when `nim-skill grill` commands run"
  - "Writes compiled PRD markdown to .nim/grill/<session-id>-prd.md when `nim-skill grill compile` runs"
  - "Reads/writes local delivery contracts and post-delivery evidence under .nim/deliver/ when `nim-skill deliver` runs"
  - "Runs verify commands (test/lint/command strategies) via the shell"
  - "Optional: forwards error traces to Sentry when SENTRY_DSN is set (no-op otherwise)"
identity:
  capability: "agent-harness-runtime"
sub_skills:
  - skills/nim-guard
  - skills/nim-error-handler
  - skills/nim-monitor
  - skills/nim-enforcer
  - skills/nim-context
  - skills/nim-cache
  - skills/nim-baseline
  - skills/nim-index
  - skills/nim-profile
  - skills/nim-workspace
  - skills/nim-lessons
  - skills/nim-workrule
  - skills/nim-logcompact
  - skills/nim-propose
  - skills/nim-grill
  - skills/nim-deliver
  - skills/nim-search
  - skills/nim-compact
  - skills/nim-globalmem
  - skills/nim-auditor
  - skills/nim-memory
  - skills/nim-harness
metadata:
  internal: true
---


# nim-toolkit

The one function every harnessed run passes through:

```ts
import { runHarnessed } from 'nim-skill';
const { output, verified, heals, checks, trace } = await runHarnessed(skill, input, ctx);
```

Pipeline (each layer config-gated in `nim.json`; disabled ⇒ byte-identical bare run):

```
① guard.validate(input)      Zod + agentjacking → throws GuardError
② guard.checkPolicy(ctx)     cost cap / rate / allowlist → throws GuardError
②b context.budget(est)       per-run token budget (see-verb) → warn/compact/block
③ errorHandler.run(          classify → retry/backoff/breaker/fallback/escalate
     skill.execute)          ctx carries cache/context/memory helpers
④ enforcer.verifyOrHeal      block-before-ship + bounded self-heal (memory verify-cache short-circuit)
⑤ monitor.capture(trace) → { output, verified, heals, checks, trace } + token-ROI + cache-ROI
```

Token-efficiency layers (v0.2/v0.3, all config-gated, net-token-negative):
- **context** (see) — per-run token budget + progressive disclosure + lean install.
- **memory** (remember) — verify-result cache + episodic priors (local JSONL, TTL).
- **execution** — isolated-context execution (keeps retry/heal noise out of the main window).
- **cache** — provider-agnostic cache-aware prompt assembly + ROI meter (break-even-aware).

The verify gate is only as good as its checks: in [our first small test](https://github.com/phamdat721101/nim-skill/tree/main/evals/verify-gate) it made no difference (14 of 30 wrong answers shipped with it and 14 of 30 without).

## When to use

Use it whenever an agent produces output that must be correct, calls flaky tools, or
handles untrusted input. Install it as a discovery skill (below), then either call the
CLI from your agent's shell or import `runHarnessed()` in code. For a hard guarantee,
wire `nim-skill enforce "<cmd>"` into a pre-commit hook or CI — the agent cannot skip it.

## CLI

```bash
nim-skill run "npm test" --enforce --monitor   # run a command inside the harness
nim-skill enforce "npm test"                    # verify-gate (exit 1 on fail)
nim-skill monitor                               # local trace dashboard
nim-skill add all                               # install every primitive skill
nim-skill workspace init                        # safely bootstrap an agent-ready project
nim-skill workspace handoff --goal "..." --output "..." --next "..."
```

## Hosts

These skills need the `nim-skill` command. Install it from a clone:

```bash
git clone https://github.com/phamdat721101/nim-skill.git
cd nim-skill && npm install && npm link
```

Installable into any SKILL.md-reading agent host. `install` auto-detects your hosts
(`~/.claude`, `~/.kiro`, `~/.cursor`, `~/.codex`) and copies all skills into each:

```bash
# zero-config — detects installed hosts and installs everything
nim-skill install

# target one host explicitly
nim-skill install --host claude        # or --host kiro | cursor | codex

# specific primitives / custom directory
nim-skill add nim-enforcer --dir /path/to/skills

# manual drop-in (equivalent)
git clone https://github.com/phamdat721101/nim-skill ~/.claude/skills/nim-skill
```

After install, the host discovers each primitive where it supports skill discovery; the CLI
and library interfaces remain portable for every host, including Codex automation.

## Input requirements

A `SkillDef` you pass to `runHarnessed(skill, input, ctx)`:
- `name` (string), `version` (string)
- `harness` (object) — any subset of `{ guard, errorHandler, enforcer, monitor }` (see schema)
- `execute(input, ctx)` — your logic; the harness supplies everything around it

`ctx` = `{ agentId: string }` (+ `_feedback` is injected on self-heal retries).

## Cross-links

- Source: <https://github.com/phamdat721101/nim-skill>
- PRD package: `docs/prd/`
- Anthropic Agent Skills: <https://docs.anthropic.com/en/docs/agents-and-tools/agent-skills>
- MCP spec (P3): <https://modelcontextprotocol.io>
