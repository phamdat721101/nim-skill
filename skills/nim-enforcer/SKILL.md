---
name: nim-enforcer
description: |
  "Enforce, don't instruct" output verify-gate. Before a skill's output ships,
  run declared strategies (nonempty/json/schema/math/test/lint/command/evidence); on fail,
  block or self-heal (bounded). Runs inside the runtime; strict mode blocks failures.
version: 0.1.0
author: phamdat721101 (PhamDat / @nxNim9)
license: MIT
tier: primitive
parent: nim-skill
when_to_use: |
  - Verify agent output before it ships (schema, math invariants, tests, lint, a command).
  - Self-heal bad output by feeding the failure back and re-executing (bounded).
  - Gate a build/commit on a check that must pass.
install: "clone the repo, run npm install && npm link in it, then: nim-skill add nim-enforcer"
metadata:
  internal: true
---

# nim-enforcer

```ts
import { verifyOrHeal } from 'nim-skill';
const vr = await verifyOrHeal(output, { strategies: [{ kind: 'schema', required: ['id'] }], maxHeals: 3, mode: 'strict' }, { reExecute });
if (!vr.verified) block(vr.checks);
```

Config (`nim.json` → harness.enforcer): `{ strategies, maxHeals (0-5), mode: "strict"|"warn"|"off" }`.
CLI: `nim-skill enforce "npm test"`.

The gate is only as good as its checks. In [our first small test](https://github.com/phamdat721101/nim-skill/tree/main/evals/verify-gate) it made no difference: 14 of 30 wrong answers shipped with it and 14 of 30 without.

Use `{ kind: 'evidence', claimField, evidenceField, forbiddenSource? }` for
external-state claims. Evidence must contain a non-empty `source`; a configured
`forbiddenSource` rejects a self-reported success response.
