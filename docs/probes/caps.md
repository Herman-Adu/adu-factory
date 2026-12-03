# `--max-turns` and `--max-budget-usd`: what a cap hit returns

Probe: `node docs/probes/caps.mjs`. It runs a task that needs three dependent tool calls, once with
`--max-turns 1` and once with `--max-budget-usd 0.001`, with `--output-format json`.
Observed 2026-12-03 on **Claude Code 2.1.335**, model claude-sonnet-5-5.

## Result

Both caps enforce. Both end the run with exit code 1 and `is_error: true`, no `structured_output`.

| Flag | `subtype` | `terminal_reason` | `is_error` | `num_turns` | `total_cost_usd` | `structured_output` | `errors` | exit |
|---|---|---|---|---|---|---|---|---|
| `--max-turns 1` | `error_max_turns` | `max_turns` | true | 2 | ~0.066 | absent | `["Reached maximum number of turns (1)"]` | 1 |
| `--max-budget-usd 0.001` | `error_max_budget_usd` | `budget_exhausted` | true | 1 | ~0.055 | absent | `["Reached maximum budget ($0.001)"]` | 1 |

Things to know:

- **`num_turns` exceeds the cap.** `--max-turns 1` ended at `num_turns: 2`: the cap stops the run when
  it would start the next turn, after the first turn's tool call was answered.
- **Spend passes the cap.** `--max-budget-usd 0.001` stopped after one API call costing ~$0.055. The
  check runs after a call, so the cap is a ceiling on *further* calls, not on one call. The docs say so
  ("Spend can pass the cap, so leave headroom").
- **A cap is not always hit.** If the model finishes inside the cap, the run is a normal `success`
  (`terminal_reason: completed`). An earlier probe with parallel tool calls finished in one turn under
  `--max-turns 1`. A cap is a guard, never a guarantee the run was cut short.
- **Output shape.** With `--output-format json` in this setup stdout was a JSON **array of events**
  (`system`, `assistant`, `user`, ..., `result`), the `result` object last, not a bare object. A caller
  must pass `acceptRun` that last `type: "result"` element; the array itself is rejected as not an object.
- Nothing is lost on rejection: the spine saves the raw result and records no verdict (fail closed).

## Documented?

Checked against `code.claude.com/docs/en/cli-reference` and `/en/headless` on 2026-12-03.

- `--max-turns` **is documented** (CLI reference flags table): "Limit the number of agentic turns (print
  mode only). No limit by default." It is absent from `claude --help` in 2.1.335, and a non-number is
  rejected: `option '--max-turns <turns>' argument 'abc' is invalid. must be a number`.
- `--max-budget-usd` **is documented** and is in `--help`: "Stop the run once estimated spend on API
  calls reaches this amount (print mode only)", a client-side estimate that can differ from the bill.
- **Neither page documents the cap-hit result** (subtype, exit code, `terminal_reason`). The table above
  is observed behaviour only; re-run the probe after a Claude Code upgrade.

## Consequence

No replacement control is needed for either cap. Two limits are known: the budget cap can be passed by
one call, and neither flag bounds wall-clock time (a hung tool or a slow call is not a turn or a cost).
If the launcher needs a time bound, add a timeout there; this probe did not test one.

The spine pins the two result shapes as rejected runs: `factory/test/caps.test.ts`. The fixtures in
`factory/test/fixtures/` are the observed results trimmed to the fields in the table (exact values,
including cost, live there); the max-turns one came from an earlier run of the same flag with a
different long task, and the probe above reproduced the same subtype and reason.
