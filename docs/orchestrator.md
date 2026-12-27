# The orchestrator: `/factory run`

Label an issue `ready-for-factory` (and give it a `surface:*` label for each kind of work it is), then in Claude Code:

```
/factory run          every labelled open issue, up to concurrency at once; also resumes
/factory run <n>      one issue
```

The skill (`.claude/skills/factory`) writes nothing. It runs spine commands and reports; every
state change is `bin/job` (or `bin/gate`), which refuses an illegal move. `orchestrator-skill.test.ts`
proves it has no write tool and no command outside the spine's own.

## Spine commands

- `job create <n>`: a job in `queued`. Refuses a pull request, a closed or unlabelled issue, no
  surface label or an unknown one, and a full house (`concurrency`).
- `job queue`: read-only. One tab-separated line per issue, `action issue job stage note`:
  `resume` (start it from its stage), `new`, `hold` (no free slot), `wait` (a person, or an agent this
  repo lacks, is needed), `skip`. It never hands out more `resume`/`new` lines than `concurrency`, and
  one at a time for each of `exclusiveSurfaces`: a job with several surfaces is held if any of them is taken. An answered
  `needs-info` job goes by the labels it has now, and waits while they cannot be used.
- `job list` now ends each line with the job's cost so far.

A job holds a slot while it runs. A parked job (`needs-info`, `needs-human`) or one waiting for an
agent the repo does not have (reviewer, approver) holds none, so it cannot starve the queue.

## Resume

State is in `factory/jobs/`. After a killed session run `/factory run` again: `queue` lists every job
at its stage, and a lock left by a dead process is taken over (`src/lock.ts`); one whose owner is alive
still refuses.

## The human loop

A job parked in `needs-human` or `needs-info` waits for a person. Both commands read their text from
stdin, never from an argument, and `--by <name>` overrides the operator they are attributed to.

- `job feedback <n>`: `needs-human` to `build`. The text is saved as the next `feedback-<k>.md` in the
  job folder, named in the builder's and every reviewer's prompt, and the builder gets a fresh round
  budget. Refuses empty text, any other stage, and a full house (the same `concurrency` rule as `create`).
- `job reject <n>`: `needs-info` or `needs-human` to `rejected`. The reason is saved as `rejection.md`
  and in the history entry, posted on the issue, and the job's PR (if any) is closed. Refuses an empty
  reason. If GitHub fails the job stays rejected and the command says what to finish by hand.
- `job summary [<n>...]`: one table (job, issue, stage, round, PR, cost, time) and a total, which is the
  API-equivalent cost of the factory's agents only, not a bill.

The moves that bring a job back to work (`needs-info -> intake`, `needs-human -> build`, and `reopen`
from `rejected`) all check for a free slot. `reopen` stays the human-only way back from `rejected`.

## Talk mode: `/factory <anything>`

Anything after `/factory` that is not `run` is a person talking to the factory. The skill works out which
of five things they mean, and asks when it is not clear:

- a question (status, cost, why a job escalated, what a reviewer said): answered read-only from
  `job list`, `job summary`, `job show` and one line of the job's files;
- feedback on a `needs-human` job: `job feedback <n>`, then `/factory run <n>`;
- rejecting or benching a `needs-info` or `needs-human` job: `job reject <n>`;
- an answer to a `needs-info` question: `job answer <n>` posts it on the issue (the job stays in
  `needs-info`; the queue then lists it as `resume`), then `/factory run <n>`;
- a new feature: `job new-issue --surface <name>[,<name>...]` opens the issue labelled for the queue and prints its
  number, then `/factory run <n>`.

The person's words go on stdin in a quoted heredoc, never into a command line. The skill still has no
write tool; `answer` and `new-issue` are spine commands, like `feedback` and `reject`, and
`orchestrator-skill.test.ts` holds the new text to the same allowlist. The one v2 behaviour not
copied: v2 lets the skill post the comment itself; here the spine does.

## The pipeline

The pipeline is whole: reviewers (`docs/reviewers.md`), then the approver and `job merge` (`docs/approver.md`). A job in
`approve` is run with `job approve-run <n>`; an approved one is merged by `job merge <n>` when `autoMerge`
is on and a check is marked as the tests, and waits as `wait` ("merge PR #n, then run job reconcile <n>") otherwise.
