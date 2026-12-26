# Does the verify gate help?

Ten small coding tasks, one model, three ways of working. The rules below were written before the first run.

| Way | What happens |
|---|---|
| Plain | The model answers once and the answer ships |
| Review | The model is asked to check and fix that same answer. Nothing is executed |
| Gate | nim-skill's `verifyOrHeal` runs the examples from the prompt on that same answer. On failure it returns the error to the model, up to twice, and blocks the answer if it still fails |

- **Score:** an answer is correct only if it passes the shown examples and a hidden set that follows from the task description. The model never sees the hidden set.
- **Fairness:** all three ways start from the same first answer and see the same description and examples. The model gets no tools and no project instructions.
- **Main number:** wrong answers shipped, out of all runs. Lower is better.
- **No tuning:** tasks and checks do not change after a run. If a check turns out to be wrong, the change is written down here.

```bash
npm run build
node evals/verify-gate/run.mjs --self-test   # reference answers pass, empty answers fail
node evals/verify-gate/run.mjs               # needs the claude CLI, signed in
```

## Result, 2026-12-26: no difference

Claude Haiku 4.5, 10 tasks, 3 trials each. [Full data](results/2026-12-26-claude-haiku-4-5.json).

| Way | Correct | Wrong answers shipped | Extra model calls | Cost |
|---|---|---|---|---|
| Plain | 16 of 30 | 14 of 30 | 0 | $1.04 |
| Review | 18 of 30 | 12 of 30 | 30 | $1.98 |
| Gate | 16 of 30 | 14 of 30 | 1 | $1.06 |

**Why the gate did nothing:** 29 of 30 first answers already passed the shown examples, so it had nothing to catch. It fired once, repaired the shown failure, and the answer still failed a hidden check. All 14 wrong answers passed every check the gate had.

**What this means:** a gate is only as good as its checks. Running examples the model has already read adds almost nothing. A gate needs checks the model has not seen or did not think about.

**Limits:** one small model, small tasks and 30 runs. Review fixed two more answers than plain, which is too few to call an improvement. This tests only the verify gate, not memory, guards or retries.

**Next test:** the same tasks, with the gate running checks written from the description by a separate call that never sees the answer.

**Changes after the run:** the time limit for each check went from 5 to 30 seconds, because a busy machine could trip it. No check timed out in the run above, so its numbers are unaffected.
