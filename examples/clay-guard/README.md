# clay-guard

Stop a coding agent from shipping silently broken Clay workflows or paying for the same failed run again and again.

Works alongside the [Clay agent plugin](https://github.com/clay-run/agent-plugins) in Claude Code, Codex and Cursor. Not affiliated with Clay. The recipe makes no network calls of its own; `--workflow` reads through your signed-in `clay` CLI.

## What it catches

| Trap | Reported in | What clay-guard does |
|---|---|---|
| Failed agent runs still bill credits, and every retry bills again | [#18](https://github.com/clay-run/agent-plugins/issues/18) | The 4th identical failing `clay …` call in one session is denied until the agent changes its plan, so a stuck loop pays for at most 3 attempts |
| Pins built from the docs (`$.toolResult.result`) resolve to `undefined` without an error | [#19](https://github.com/clay-run/agent-plugins/issues/19) | `check-workflow.mjs` fails the export |
| Deleting a node breaks downstream inputs, and Clay's validation doesn't flag it. As of CLI 1.33.0, the delete silently removes the downstream pin (`affectedNodeIds: []`); older exports keep a pin to the deleted id | [#21](https://github.com/clay-run/agent-plugins/issues/21) | `check-workflow.mjs` warns on any input with no `sourceNodeId`, and fails on any `sourceNodeId` that isn't in the graph |
| Shared tool configs silently rewire other workflows; manual triggers read back as `live` | [#20](https://github.com/clay-run/agent-plugins/issues/20), [#23](https://github.com/clay-run/agent-plugins/issues/23) | Seeded lessons are recalled at session start, so the agent sees the trap first |

## Install (from your project root)

```bash
git clone https://github.com/phamdat721101/nim-skill.git ../nim-skill
(cd ../nim-skill && npm install && npm link) && nim-skill install   # CLI + lifecycle hooks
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
node check-workflow.mjs --workflow wf_abc123          # read it live through the signed-in clay CLI
node check-workflow.mjs my-workflow.json              # or check a saved JSON document
node check-workflow.mjs --workflow wf_abc123 --strict # warnings fail too
```

## Limits

- Field names were verified on a live workspace with clay CLI 1.33.0 on 2026-12-21. Pins live in `nodes[].inputSchema.properties.<input>.{sourceNodeId, sourcePath}`, and agent nodes carry `agentModel` and `outputSchema`. `clay workflows graph get --mode full` leaves out `inputSchema`, so `--workflow` also reads each node with `clay workflows nodes get`. That makes one CLI call per node. These are reads only; no workflow is run.
- `fixtures/live-export-2026-12-21.json` is a real read from a test workspace.
- The retry cap is per session (task), not per day.
- The lessons describe the platform as of 2026-12; each says when to re-check it. Delete a lesson once Clay fixes the issue.
