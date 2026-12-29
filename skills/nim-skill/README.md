# nim-skill

A skill that makes a coding agent run your project's real checks before it reports work as finished.

```bash
npx skills add phamdat721101/nim-skill --skill nim-skill
```

Then ask your agent to finish a task as usual, or say "verify this before you call it done".

## What it does

- Runs your `typecheck`, `lint` and `test` scripts, or any command you name, and reports each exit code.
- Returns `VERIFIED`, `NOT VERIFIED`, `NEEDS REVIEW` or `NO CHECKS`. A run with zero tests, or only skipped ones, is `NO CHECKS`. It reads the summaries of node:test, Vitest, Jest, pytest, unittest, cargo, Go, Mocha, Bun, Deno and Playwright.
- Returns `NEEDS REVIEW` when the change passed but also skipped a test, added `.only`, deleted a test file, or changed the `test`, `lint` or `typecheck` command.
- Marks a pass as `STALE` when files change afterwards (in Git repositories).
- Lists test files changed in the working tree.

`verify.mjs audit --base origin/main` does only the comparison. It runs none of your commands.

## What it runs and stores

It is two readable Node.js files with no dependencies and no network calls of its own. It runs your project's own commands with your permissions, and those commands can do anything they normally do. In a Git repository it saves the last result in `.git/nim-skill-verify.json`. It sends nothing anywhere.

## Limits

A skill is guidance: the agent can still ignore it. A pass proves only that the listed commands succeeded. The comparison reads text patterns in JavaScript, TypeScript, Python, Go and Rust. It does not notice a changed runner config or CI file, an assertion that was loosened or a wrong expected value, and it flags honest changes too. Use CI or a required status check when you need enforcement.

The [repository](https://github.com/phamdat721101/nim-skill) also holds a larger toolkit with its own command-line tool. This skill does not need it. MIT licensed.
