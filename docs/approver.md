# The approver and `job merge`

A job whose routed reviewers all approved is in `approve`. Two commands finish it.

```
node factory/bin/job.ts approve-run <issue>     the approver decides
node factory/bin/job.ts merge <issue>           the only merge
```

## The approver

`factory/agents/approver.agent.md`, role `approver`, read-only (`Read, Grep, Glob, StructuredOutput`), on
`config.models.approver`. It reads the ticket, the builder's report, the gate result, the diff, the review of every
routed lens for the round and any `feedback-<k>.md` (all as paths, never in the prompt, and all as data), and answers through a schema:
`verdict` (`APPROVE` or `ESCALATE`), a `summary` of three to five bullets, `injection_suspected`, and a
`question`. An `ESCALATE` must carry the question and an `APPROVE` must not: a person is asked one specific
thing, and "this is fine" is not escalated. An approver that suspects an injection is recorded as `ESCALATE`.

**Always escalate.** Some changes are a person's to accept however clean the reviews are: money, access or
identity; deploy, CI or hosting config; a schema migration; email; production data; a new dependency; a
business decision taken as an assumption. The list is in the agent's prompt, and a project adds to it in
`factory/addenda/approver.addendum.md` (`factory/agents/README.md`, "Project addenda"). The approver has no
git, so it judges the list on `round-<n>/diff.patch`, the diff the reviewers read. A person
accepts such a change by merging the PR, or with `job feedback`, which the next round's approver reads and does
not ask about again. It is a prompt rule: no
code checks that a change on the list was escalated.

`approve-run` refuses, spawning nothing, unless the job is in `approve` with a risk, has no approver verdict
this round, has a passing pre-review gate for this round, and has the diff and a review file for every routed lens. It
takes `approve.lock`, launches the approver in the job's worktree, saves the raw result (`approve-raw.json`),
records the verdict with its `costUsd`, writes `round-<n>/decision.md` (first line `VERDICT: ...`), and then:

| verdict | `autoMerge` | what happens |
| --- | --- | --- |
| `ESCALATE` | either | job to `needs-human`; PR marked ready; the question is posted on the PR |
| `APPROVE` | off | job stays in `approve`; PR marked ready, for a person to merge |
| `APPROVE` | on | job stays in `approve`; the PR stays a draft until `job merge` has gated it |

The verdict is saved before GitHub is told, so a failed call cannot lose it; it is reported for a person to
finish by hand. A run that hit a cap, errored or returned output that does not parse records nothing.

## `autoMerge: false` (this is where we diverge from v2, which has no such flag)

`autoMerge: true` with no check marked as the tests (`"runsTests": true` in `factory/checks.json`; README, "The check
that runs the tests") is treated as off everywhere below and in the table above, and the refusal, the queue's note and
the doctor name that reason (`factory/src/auto-merge.ts`). A PR approved while the factory could still merge is a draft:
if the mark or `autoMerge` is taken away before `job merge` ran, press "Ready for review" on GitHub before merging. v2 has no such rule: a repo without tests merges on `APPROVE`.

An `APPROVE` has to have a legal move. It is this: the job **waits in `approve`**, the PR is ready, and
`job queue` reports it as `wait`, `merge PR #n, then run job reconcile <issue>`, with the reason. It holds no
concurrency slot. When a person merges the PR, the queue reports it as `resume`, `PR #n is merged: reconcile`, and
`job reconcile <issue>` moves it `approve -> merged` (the host must say merged; the approver's `APPROVE`
must be on the job) and closes the issue. `approve -> merged` is the one edge added for this.

A job a crash left in `merging` stays a `resume` and keeps its slot, because the queue cannot tell a crash from a merge
still running. `job merge` can, by its lock: with `autoMerge` off it refuses the crashed one and says how a person
finishes it (`job advance <issue> needs-human`, then merge and reconcile). With it on, it takes the merge up again.

## `job merge`

Deterministic, no model, the only code that merges. It **refuses**, changing nothing, unless the job is in
`approve` (or `merging`, after a crash), the approver's verdict for the round is `APPROVE`, `autoMerge` is
on with a check marked as the tests, and the job has a PR. Then:

1. `approve -> merging`.
2. Merge `origin/<base>` into the branch in the worktree. A conflict is aborted, so the tree is as it was.
3. Run the gate in its **pre-merge** phase on the result (another job may have merged since the last
   pass), with the checks from the main checkout. The result is saved on the job, and its report as
   `round-<n>-gate-pre-merge.md` for the next builder.
4. Push the job's own branch (`HEAD:refs/heads/<branch>`, never forced, never a base branch).
5. Mark the PR ready (GraphQL; REST has no endpoint for it, the one GraphQL call in the factory).
6. Wait for the required checks on the gated head sha. CI that skips drafts starts only on
   `ready_for_review`, so GitHub refuses a merge asked for straight after step 5. Which checks, and what
   counts as a pass, is decided by the reader `finish` uses too (`scripts/worktree/checks.mjs`; the rules are
   in the README, "Required checks"): the names in `worktree.config.json` must succeed, and what else GitHub
   requires, by rulesets or classic protection, must finish without failing. With neither, the merge is
   refused. The checks are read every 3s. A check that fails on the ready PR stops the wait at once, and a
   cancelled one is re-run once. What a check said before the PR became ready counts at once when its workflow
   does not run on `ready_for_review`, and otherwise only when no new run of it turns up within two minutes. A read that fails is tried again, five times in a row at most. The wait is capped at 10 minutes (`CHECKS_TIMEOUT_MS` in `factory/src/merge-checks.ts`: about 17
   times the slowest `CI` run, 34s, of the last 40, measured 2026-12-16) unless `checksTimeoutMinutes` says
   otherwise; a check that never reports, or is still running at the cap, is a timeout. Another job waits for
   its merge turn that long plus 20 minutes.
   This is a poll, not GitHub auto-merge, because enabling auto-merge is GraphQL-only. v2 calls
   `gh pr merge` straight after its gate and does not wait.
   When a check has run more than once on the sha, the newest run counts, so a re-run that passes
   replaces an earlier failure; a `skipped` run never replaces one that ran. A draft's run and the ready PR's that
   came in together have no order: both must finish, and neither may fail; one that was
   cancelled does not count beside the other.
7. Merge through the REST API, as the repo's `mergeMethodCommand` answers for this head when `worktree.config.json` has one
   (README, "Merge or squash, for each PR") and else with `config.mergeMethod` (`squash` by default), only if the PR head is the
   commit that was gated: GitHub answers 409 if it moved.
8. Only when GitHub reports the PR merged: `merging -> merged`, and the issue is closed.

A conflict, a failing gate, a failed push, a PR that cannot be readied, a required check that fails, never
reports or times out (nothing is merged on a red or missing check), a `mergeMethodCommand` that
gives no usable answer, a merge GitHub refuses (a moved head, a
branch rule) or a merge it does not confirm moves the job to `needs-human` with the
reason in the history and on the PR. If the PR is already merged, nothing is run: it is only recorded.
The command exits 3 when the job went to `needs-human`.

The ticket's "only `factory/*` branches are pushed" holds as "only the job's own branch": this repo's job
branches are named by the worktree script (`feat/<n>-<slug>`), not `factory/<n>`, so the rule that is
enforced is that the base is never pushed and the push is never forced.

## Caps

`APPROVE_MAX_TURNS` 20 and `APPROVE_MAX_BUDGET_USD` 1, in `src/approve-launch.ts`. **Provisional**: the runs
below are measured, but the caps are not yet set from them, at about twice the largest run as `docs/build-agent.md`
did for the builder (#204). To measure one job in `approve`: `APPROVE_LIVE_ISSUE=<n> node factory/live/approve.live.ts`.

| runs | turns | cost | verdict |
| --- | --- | --- | --- |
| 21 runs over 20 fixture jobs, to 2026-12-24 (`approve-raw*.json`) | 8 to 14, mean 11.0 | $0.055 to $0.147, mean $0.093 | 20 APPROVE, 1 ESCALATE (#98) |
