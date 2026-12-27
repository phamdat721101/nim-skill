# xrpl-solver-guard

Stop a coding agent that works on an XRPL solver or trading bot from repeating the submit mistakes that cost fees, sequences or a double-executed trade.

Not affiliated with Ripple, the XRPL Foundation or any project cited below. The recipe makes no network calls of its own.

## What it catches

| Trap | Reported in | What the recipe does |
|---|---|---|
| Re-sending the same signed blob after `tefPAST_SEQ` / `terPRE_SEQ` | [XRPL transaction results](https://xrpl.org/docs/references/protocol/transactions/transaction-results) | The 4th identical failing command in one session is denied until the agent changes its plan. A seeded lesson tells it to re-read `Sequence` and re-sign, or to use Tickets |
| `submitAndWait` reports a tx validated in its last ledger as expired; re-signing then trades twice | [theahaco/xrpl.js#16](https://github.com/theahaco/xrpl.js/issues/16) | Seeded lesson: look the hash up in a validated ledger before resending |
| Batch `tfOnlyOne` / `tfIndependent` skip the duplicate sequence check, so later inners fail `tefPAST_SEQ` | [XRPLF/xrpld#6926](https://github.com/XRPLF/xrpld/issues/6926) | Seeded lesson: a distinct Sequence or Ticket per inner tx; test on testnet |
| Two tokens with the same currency code from different issuers get merged | [hummingbot#8463](https://github.com/hummingbot/hummingbot/issues/8463) | Seeded lesson: key every asset on currency plus issuer |
| Crediting `Amount` on a partial payment | [Partial payments](https://xrpl.org/docs/concepts/payment-types/partial-payments) | Seeded lesson: settle on `meta.delivered_amount` |

The lessons are recalled at session start, so the agent sees the trap before it writes the code.

## Install (from your project root)

```bash
git clone https://github.com/phamdat721101/nim-skill.git ../nim-skill
(cd ../nim-skill && npm install && npm link) && nim-skill install   # CLI + lifecycle hooks
R=https://raw.githubusercontent.com/phamdat721101/nim-skill/main/examples/xrpl-solver-guard
mkdir -p .nim
curl -fsSL $R/nim.json -o nim.json                      # skip if you already have one; merge the "hooks" block
curl -fsSL $R/lessons.seed.jsonl >> .nim/lessons.jsonl
curl -fsSL $R/agent-support-log.seed.md >> .nim/agent-support-log.md
```

Hooks only act in a repo that has a `nim.json`; everywhere else they do nothing.

## Preview a submit before it lands (optional, with nim-team)

[nim-team's defi-workspace](https://github.com/phamdat721101/nim-team/tree/main/defi-workspace) has a sim guard that turns every xrpl.js `Client.submit` / `submitAndWait` into rippled's [`simulate`](https://xrpl.org/docs/references/http-websocket-apis/public-api-methods/transaction-methods/simulate) command, so a `tec` result shows up before it burns the fee and the sequence:

```bash
npx degit phamdat721101/nim-team/defi-workspace my-desk && cd my-desk && npm install
export DW_HOST_SCRIPTS_DIR=/path/to/your-bot
export DW_EXTRA_XRPL=/path/to/your-bot/node_modules/xrpl
npm run ws:sim -- submit.ts
```

Nothing leaves the machine unless the desk's own policy is locked and `DW_EXECUTION=live` is set.

## Limits

- **Batch cannot be previewed.** rippled's `simulate` returns `notImpl` for a `Batch` transaction (`Simulate.cpp`, XRPLF/xrpld `develop` at `a421ce87f5`, checked 2026-12-21). Under the sim guard a Batch submit fails instead of being sent; test Batch on testnet or devnet.
- **No result-code classifier.** Nothing here sorts `tef` / `ter` / `tec` results into retry, re-sequence or stop automatically. The lessons describe the right move; the agent still has to make it.
- The retry cap counts identical failing tool calls (for example `node submit.mjs` run again and again) per session, not retries inside your bot's own loop.
- The lessons describe the protocol and libraries as of 2026-12; each says when to re-check it. Delete a lesson once its issue is fixed.
