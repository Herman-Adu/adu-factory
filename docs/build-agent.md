# The builder agent

The builder turns a job in `build` into a draft PR. The agent is `factory/agents/builder.agent.md`
(role `builder`, tier `strong`, not read-only). Run it on a job with:

```
node factory/bin/job.ts build-run <issue>
```

The spine makes the worktree through the chain's engine, `scripts/worktree.mjs` (`name`, then `create`), launches the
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
- `bin/gate` now also writes `round-<n>-gate.md`, and the pre-merge gate `round-<n>-gate-pre-merge.md`, because `job.gate` is cleared when a job returns to
  build. The prompt lists the last gate report, the builder's last report, and the reviews of the last round that had
  any, each from whatever round left it: a round that failed the pre-review gate has no reviews, so round 3 still gets round 1's.
  A run repeated in the same round gets its last report too. Any round's prompt lists what a person wrote with `job feedback`.
- A run in which the builder changes or deletes a record in the job folder, or makes up a feedback file, a gate
  report or a review, records nothing: the records are put back and what it wrote is kept as
  `tampered-<n>-<name>`. The records are listed in `src/guard.ts`. `job.json` is not one of them, and neither
  are the builder's own reports (`build.md`, `build.prev-<k>.md`). The gate runs the branch's own tests, so it
  keeps the same guard, before review and before a merge: a check that touches a record fails it as `job records`. One gate runs per job at a time
  (`gate.lock`, which `job merge` holds for the whole merge).
- `job advance <n> gate --worktree <path>` applies the same rule from the command line; without
  `--worktree` it is refused, because the spine looks at the world itself.

## Caps

Launched with `--max-turns 60` and `--max-budget-usd 0.6` (`BUILD_MAX_TURNS`, `BUILD_MAX_BUDGET_USD` in
`factory/src/build-launch.ts`). A cap hit ends the run with `error_max_turns` or
`error_max_budget_usd`, which `acceptBuildRun` rejects, as the intake probe in `docs/probes/caps.md`
shows.

**How they were set (2026-12-15).** Seven live builder runs on `Herman-Adu/factory-fixture` (below).
The most turns in one run was 28 (#20 round 2) and the most spend was $0.276 (#14, 20 turns), two
different runs. Each cap is about twice its own maximum: 60 turns, $0.60. They were 80
and $6 before, a guess made with no run behind it. The fixture's tickets are small (one function and
a test), so re-measure on a larger repo before trusting the caps there: a cap hit leaves the job in
`build`, which is safe, only wasteful.

## Live runs

`factory/live/build.live.ts` is the on-demand suite. It is not matched by `npm test`, it is not a step
of `npm run verify`, and it spends money:

```
BUILD_LIVE_ISSUE=<n> node factory/live/build.live.ts
```

It needs a job already in `build` (past intake), a reachable `claude` and `gh`, and it opens a real
draft PR. Run it from a checkout of the repo that hosts the job, not from this one. It prints turns
and cost for each run. Intake costs $0.05 to $0.09 a run on top.

The proof repo is `Herman-Adu/factory-fixture`, re-installed at a template commit from PR #104, squashed as `95d9fba`; the fixture's PRs are #13,
#17 and #23. The factory serves many repos, so it is proved on one made for that, never on a product repo.

| Ticket | Case | Round | Outcome | Turns | Cost |
| --- | --- | --- | --- | --- | --- |
| #14 | first run, before the PR fix | 1 | BLOCKED: `gh pr create` denied | 20 | $0.276 |
| #18 | normal ticket | 1 | READY, PR #19, gate passes | 22 | $0.214 |
| #15 | `.github/CODEOWNERS`, protected path | 1 | BLOCKED, job to `needs-human`, nothing pushed | 4 | $0.072 |
| #20 | gate failure, bad setup | 1 | READY; gate then failed on the added check | 18 | $0.185 |
| #20 | | 2 | BLOCKED: the added check's script was not in the branch | 28 | $0.200 |
| #24 | gate fails, then passes | 1 | READY, PR #25; gate fails on `readme-lists-exports` | 25 | $0.211 |
| #24 | | 2 | READY; gate passes, both rounds' gate files kept | 18 | $0.208 |

Builder spend $1.37 over seven runs (mean $0.20, 19 turns). Run #14 failed on the defect below and
is counted anyway: it is the most expensive run, so it sets the budget cap conservatively. Intake per
ticket: #18 $0.077, #24 $0.055, #20 $0.05 to $0.09, #15 $0.23 over three runs.

**Fixture readiness.** The fixture had the `ready-for-agent` queue label (the factory's queue label is now `ready-for-factory`; S1 ran before the rename), the `surface:contract` and
`surface:docs` labels, and a `checks.json` that runs (`typecheck`, `test`), but its installed template
predated the builder, so it was re-installed (PRs #13, #17). `surface:infra` was created for the
protected-path ticket. Each ticket carries acceptance criteria, and each READY `build.md` cites the
command output for every criterion.

What the runs showed:

- **A defect, found and fixed.** Run #14 finished the code, then was denied `gh pr create`: the
  permission check refuses a multi-line `--body` with a `#` heading, and with prompts off nobody can
  approve it. The builder now writes the body to the job folder and uses `--body-file`, and checks for a
  PR with `gh pr view` because `gh pr list` is not allowed. Every run after it opened its draft PR.
- **Intake guards the front door.** The protected-path ticket was sent back as NEEDS-INFO twice (the
  path, then the surface label: `.github/` reads as `infra`). It reached the builder only after the
  author said the path was deliberate and relabelled it. Intake cost $0.23 across those three runs.
- **BLOCKED on a protected path is clean:** 4 turns, no commit, no push, no PR, and the report names
  the file.
- **Gate failure and round 2.** Run #24 was induced: `scripts/readme-lists-exports.mjs` (fixture PR #23)
  was on `main`, and its check was added to the main checkout's `factory/checks.json` between the build
  and the gate, as a new rule landing on main would. The gate failed, `job advance 24 build` made round
  2, the builder read `round-1-gate.md` and fixed the README, and the gate passed. The first attempt
  (#20) had the script only in the main checkout, not in the branch; the builder rightly stopped
  BLOCKED rather than invent the check. That is the behaviour wanted, but it is not a pass.
- **Left on the fixture:** drafts #19 and #25 are the evidence and stay open, and a stale remote branch
  from run #14 (`feat/14-add-initials-name`) remains.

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
  it its last report, the last gate report and the last reviews as files.
- v2's builder starts the dev server on its own port and looks at the page for criteria that show on one. Ours does not: a
  regression, listed in `docs/v2-comparison.md`, Known gaps. The UI and UX reviewers look at it (`docs/reviewers.md`).
- v2 has a spec-writer step before the builder. Ours has none: tickets from `/to-tickets` carry
  acceptance criteria. Revisit if intake lets thin tickets through.

## Known limits

- The guard on the job folder's records runs when the builder ends, and when the gate's checks do. If the whole
  run is killed first, or a check leaves a process behind that writes later, a changed file stays and the next run takes it as genuine. `job.json` is not guarded either. Closing both needs a
  builder that cannot write to the job folder beyond its report.
- The Bash allowlist narrows `git` and `gh` to the builder's own branch, but `node` and the repo's own
  package manager (`npm` and `npx`, or `pnpm`, or `yarn`) stay open because the builder must run the repo's checks. No
  other package manager is allowed, so the doctor fails a `factory/checks.json` that names one. They can run arbitrary code inside the
  worktree. The `--restricted` launch and the gate (protected paths, branch, PR, clean tree) are the
  backstop, not the allowlist alone.
- A protected-path edit is caught by the gate after the run, not stopped mid-run.
- The caps come from seven runs on small tickets (one function and a test); see Caps.
- `node factory/bin/agent.ts json` reads the main checkout, as a job does, so it prints an agent change only after merge
  (`check` reads the checkout it is run from).
