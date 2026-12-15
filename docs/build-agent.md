# The builder agent

The builder turns a job in `build` into a draft PR. The agent is `factory/agents/builder.agent.md`
(role `builder`, tier `strong`, not read-only). Run it on a job with:

```
node factory/bin/job.ts build-run <issue>
```

The spine makes the worktree through `factory/bin/worktree.ts` (`name`, then `create`), launches the
builder in it, reads the report, and records the outcome. The ticket reaches the builder as a file
(`intake-input.json`, written by the intake run), never in the prompt, and the agent treats it as data.

## What the spine decides

The builder proposes; the spine disposes. `build.md` is the builder's claim, and the spine checks it
against what git and GitHub say before a job moves.

- `build.md` first line is `STATUS: READY` or `STATUS: BLOCKED`. A READY report needs a
  `## Summary` of three to five bullets.
- Build to gate (`refusal()` in `factory/src/stages.ts`, rules in `factory/src/build.ts`) needs all of:
  the builder's READY recorded for this round, `build.md` says READY, the remote branch equals the
  worktree HEAD, an open PR exists for the branch, it is a draft, its body closes the issue, and
  `git status --porcelain` is empty. A refusal lists every reason, not only the first.
- `STATUS: BLOCKED` moves the job to `needs-human`.
- The verdict is recorded on `job.json` as `PROCEED` (READY) or `ESCALATE` (BLOCKED), with `costUsd`
  and `raw` (the saved `build-raw.json`), so the schema did not change.
- A run that hit a cap, errored, or left no valid `build.md` records nothing and leaves the job in
  `build`. The previous `build.md` is renamed to `build.prev-<k>.md` before each run, so a report
  found afterwards is always from this run.
- A protected-path change fails the gate (`protectedViolations`, unchanged). The builder is told the
  protected patterns by name in its prompt and ordered to stop as BLOCKED.
- `bin/gate` now also writes `round-<n>-gate.md`, because `job.gate` is cleared when a job returns to
  build. A later round's prompt lists that file and the previous report.
- `job advance <n> gate --worktree <path>` applies the same rule from the command line; without
  `--worktree` it is refused, because the spine looks at the world itself.

## Caps

Launched with `--max-turns 80` and `--max-budget-usd 6` (`BUILD_MAX_TURNS`, `BUILD_MAX_BUDGET_USD` in
`factory/src/build-launch.ts`). A cap hit ends the run with `error_max_turns` or
`error_max_budget_usd`, which `acceptBuildRun` rejects, as the intake probe in `docs/probes/caps.md`
shows.

**How they were set.** Intake's caps came from measured runs (observed max 6 turns and about $0.05,
with a ten-fold margin). The builder's have **not** been measured: no live run has happened yet. They
are a ceiling chosen to stop a runaway, not a forecast: a build is many more turns than a ticket read
(read, edit, test, commit, push, PR), so the ceiling is set an order of magnitude above intake's.
Replace them with measured values after the first live runs (below): the cap should be about
twice the largest run observed, and this section should say so with the date and the runs.

## Live run

`factory/live/build.live.ts` is the on-demand suite. It is not matched by `npm test` and it spends
money:

```
BUILD_LIVE_ISSUE=<n> node factory/live/build.live.ts
```

It needs a job already in `build` (past intake), a reachable `claude` and `gh`, and it opens a real
draft PR. It prints turns and cost for each run; add the figures to a section here and re-set the caps.

Demo path from the ticket: the job for adu-dev#130, already past intake.

## Against the v2 baseline

v2's builder (`.claude/agents/builder.md`, `factory/bin/gate`) is matched on: read the repo's
instructions first, follow its idioms, simplest change, run the repo's checks, verify each criterion
with evidence, stage explicit paths, push only its branch, draft PR that closes the issue, never ready
and never merge, protected paths mean BLOCKED, one report whose first line is the status, a one-line
reply, a log kept per round. Differences:

- v2 attaches a `Stop` hook that runs the checks when the builder tries to finish. Ours cannot: the
  launch is `--restricted`, which ignores settings files. Instead the checks are listed in the prompt,
  and the gate runs them again right after. The builder still learns of a failure, one stage later.
- v2 gates `build.md` by trusting it. Ours also checks the branch, PR, draft state, closing line and
  tree itself, and ties the READY to the round.
- v2 resumes the same builder with a message each round. Ours starts a fresh run per round and hands
  it the previous report and the failing gate output as files.
- v2 has a spec-writer step before the builder. Ours has none: tickets from `/to-tickets` carry
  acceptance criteria. Revisit if intake lets thin tickets through.

## Known limits

- The Bash allowlist narrows `git` and `gh` to the builder's own branch, but `npm`, `npx` and `node`
  stay open because the builder must run the repo's checks. They can run arbitrary code inside the
  worktree. The `--restricted` launch and the gate (protected paths, branch, PR, clean tree) are the
  backstop, not the allowlist alone.
- A protected-path edit is caught by the gate after the run, not stopped mid-run.
- The caps are not yet measured, and the adu-dev#130 demo run has not been done. `factory/live/build.live.ts`
  is the on-demand suite for it.
- `node factory/bin/agent.ts check` reads the main checkout, so it lists the builder only after merge.
