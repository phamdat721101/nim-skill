# clay-guard

Stop a coding agent from shipping silently broken Clay workflows or paying for the same failed run again and again.

Works alongside the [Clay agent plugin](https://github.com/clay-run/agent-plugins) in Claude Code, Codex and Cursor. Not affiliated with Clay. No network calls and no Clay API key.

## What it catches

| Trap | Reported in | What clay-guard does |
|---|---|---|
| Failed agent runs still bill credits, and every retry bills again | [#18](https://github.com/clay-run/agent-plugins/issues/18) | The 4th identical failing `clay …` call in one session is denied until the agent changes its plan, so a stuck loop pays for at most 3 attempts |
| Pins built from the docs (`$.toolResult.result`) resolve to `undefined` without an error | [#19](https://github.com/clay-run/agent-plugins/issues/19) | `check-workflow.mjs` fails the export |
| After delete-and-recreate, downstream pins point at a deleted node and `validate_workflow` passes | [#21](https://github.com/clay-run/agent-plugins/issues/21) | `check-workflow.mjs` fails on any `sourceNodeId` that isn't in the graph |
| Shared tool configs silently rewire other workflows; manual triggers read back as `live` | [#20](https://github.com/clay-run/agent-plugins/issues/20), [#23](https://github.com/clay-run/agent-plugins/issues/23) | Seeded lessons are recalled at session start, so the agent sees the trap first |

## Install (from your project root)

```bash
npm install -g github:phamdat721101/nim-skill && nim-skill install   # CLI + lifecycle hooks
R=https://raw.githubusercontent.com/phamdat721101/nim-skill/main/examples/clay-guard
mkdir -p .nim
curl -fsSL $R/nim.json -o nim.json                      # skip if you already have one; merge the "hooks" block
curl -fsSL $R/lessons.seed.jsonl >> .nim/lessons.jsonl
curl -fsSL $R/agent-support-log.seed.md >> .nim/agent-support-log.md
curl -fsSL $R/check-workflow.mjs -o check-workflow.mjs
```

Hooks only act in a repo that has a `nim.json`; everywhere else they do nothing.

## Check a workflow before shipping it

```bash
node check-workflow.mjs my-workflow.json            # exit 1 on errors
node check-workflow.mjs my-workflow.json --strict   # warnings fail too
```

## Limits

- The workflow export format isn't documented. The checks use the field names from the issue reports (`nodes[].id`, `sourceNodeId`, `sourcePath`, `agentModel`, `outputSchema`) and walk the JSON regardless of nesting. If your export has no `nodes[]` with ids, the script warns that the dangling-pin check was skipped.
- The retry cap is per session (task), not per day.
- The lessons describe the platform as of 2026-12; each says when to re-check it. Delete a lesson once Clay fixes the issue.
