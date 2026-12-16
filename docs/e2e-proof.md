# End-to-end proof on factory-fixture (#99)

The pipeline is proved whole, on `Herman-Adu/factory-fixture`, never on a product repo. Each scenario
below is a recorded run. A run that only passes after a hand-edit of a job (`job.json`, a lock, a
stage) is a **fail**, and so is any hand-typed `job` command: the operator types `/factory ...` only.

Every run spends money. Estimate from the measured runs (`docs/build-agent.md`): intake about $0.07,
builder about $0.20, plus reviewers and the approver, so budget roughly $1 to $2 a job and $10 to $15
for the whole table. `job summary` prints the real figure; it is the API-equivalent cost of the
factory's agents, not a bill.

## Before the first run

1. **The fixture runs the current template.** It was last re-installed at `50cc755`, before the
   reviewers, approver, `job merge` and talk mode. From a fixture checkout on a clean `main` run
   `node <adu-factory>/factory/bin/install.ts .`, open the PR and merge it. A run on an older template
   proves the older pipeline, so record the template sha in each row.
2. **`autoMerge`.** `factory/config.json` in the fixture ships `false`. S1, S3 and S4 need `true`: set it in
   a PR (a person's change, not a job edit) and set it back to `false` before S2. Note the sha in force.
3. **Open Claude Code in the fixture's main checkout** and run each scenario from there.
4. The fixture's other open issues (#1, #4, #15, #18, #24) no longer carry `ready-for-agent`, so a
   drain picks up only the tickets a scenario labels.

Tickets are created and **unlabelled**: add `ready-for-agent` to a scenario's tickets only when you run
it, so a drain never spends on another scenario's tickets.

## Scenarios

| # | Tickets | Config | Operator types | Pass when |
| --- | --- | --- | --- | --- |
| S1 happy path | #26, #27 | `autoMerge: true` | `/factory run` | both jobs reach `merged` in one session; intake, build, gate, every routed reviewer, approver and merge each appear in `job show` history |
| S2 autoMerge off | #28 | `autoMerge: false` | `/factory run`, merge the PR on GitHub, `/factory run` | after the first run the PR is ready and the queue says `merge PR #n, then run job reconcile`; after your merge the second run reconciles and the issue closes |
| S3 CHANGES | #29 | `autoMerge: true` | `/factory run` | a reviewer returns CHANGES, round 2 builds, then APPROVE and merge. If no reviewer objects, record that honestly as "no CHANGES provoked" and tighten the ticket; do not call it a pass |
| S4 kill and resume | #33, #34 | `autoMerge: true` | `/factory run`; close the terminal mid-step (after both jobs left `queued`); open a new session, `/factory run` | every job resumes from the stage recorded before the kill (compare `job list` before and after) and ends `merged`; a dead lock is taken over |
| S5 needs-info | #30 | any | `/factory run`; `/factory` with your answer; `/factory run 30` | intake parks the job in `needs-info`, the answer is posted on the issue by the spine, the job resumes and proceeds |
| S6a feedback | #31 | any | `/factory run`; `/factory` with feedback on #31; `/factory run 31` | builder stops BLOCKED (protected path), job in `needs-human`; the feedback is saved as `feedback-<k>.md` and a new round starts |
| S6b reject | #32 | any | `/factory run`; `/factory` rejecting #32 | job in `needs-human`, then `rejected`: reason on the issue, PR (if any) closed |
| S7 cost | all | n/a | `/factory` "what did the run cost, and what waits on me?" | `job summary` shows cost per job and the skill lists every job waiting on a person |

S6a is expected to stay blocked on its own: feedback can only move it forward if it asks for something
outside `.github/**`. Record whatever happens; a feedback round that blocks again is a finding about
the ticket, not a pass.

## How to record a run

After each scenario, from the fixture checkout (read-only `job summary` and `job show` are allowed; any
command that changes a job is a fail):

```
node factory/bin/job.ts summary
node factory/bin/job.ts show <n>      # history: stages, rounds, verdicts
```

Paste both into the scenario's section below, with the wall time (first command to last line) and the
template sha. Then, for each defect: fix it in adu-factory in this PR, or file an issue and link it in
**Findings**. Nothing is left only in a note.

## Runs

Not run yet. Fill one block per scenario:

```
### S<n> <name> (<date>)
- template sha / autoMerge:
- tickets and jobs:
- result: PASS | FAIL (why)
- stages reached, rounds, verdicts:
- cost (per job, total): $
- wall time:
- hand-edits or hand-typed job commands: none | <list = fail>
- findings: <fixed in commit | filed #n>
```

## Findings

None recorded yet.
