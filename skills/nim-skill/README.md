# nim-skill

A skill that makes a coding agent run your project's real checks before it reports work as finished.

```bash
npx skills add phamdat721101/nim-skill --skill nim-skill
```

Then ask your agent to finish a task as usual, or say "verify this before you call it done".

## What it does

- Runs your `typecheck`, `lint` and `test` scripts, or any command you name, and reports each exit code.
- Returns `VERIFIED`, `NOT VERIFIED` or `NO CHECKS`, so a missing test suite is never reported as a pass.
- Marks a pass as `STALE` when files change afterwards (in Git repositories).
- Warns when the output suggests that zero tests ran, and lists test files changed in the working tree.

## What it runs and stores

It is one readable Node.js script with no dependencies and no network calls of its own. It runs your project's own commands with your permissions, and those commands can do anything they normally do. In a Git repository it saves the last result in `.git/nim-skill-verify.json`. It sends nothing anywhere.

## Limits

A skill is guidance: the agent can still ignore it. A pass proves only that the listed commands succeeded. Use CI or a required status check when you need enforcement.

The [repository](https://github.com/phamdat721101/nim-skill) also holds a larger toolkit with its own command-line tool. This skill does not need it. MIT licensed.
