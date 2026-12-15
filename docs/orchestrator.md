# The orchestrator: `/factory run`

Label an issue `ready-for-agent` (and give it one `surface:*` label), then in Claude Code:

```
/factory run          every labelled open issue, up to concurrency at once; also resumes
/factory run <n>      one issue
```

The skill (`.claude/skills/factory`) writes nothing. It runs spine commands and reports; every
state change is `bin/job` (or `bin/gate`), which refuses an illegal move. `orchestrator-skill.test.ts`
proves it has no write tool and no command outside the spine's own.

## Spine commands

- `job create <n>`: a job in `queued`. Refuses a pull request, a closed or unlabelled issue, a missing
  or unknown surface label, and a full house (`concurrency`).
- `job queue`: read-only. One tab-separated line per issue, `action issue job stage note`:
  `resume` (start it from its stage), `new`, `hold` (no free slot), `wait` (a person, or an agent this
  repo lacks, is needed), `skip`. It never hands out more `resume`/`new` lines than `concurrency`, and
  one at a time for each of `exclusiveSurfaces`.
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
  job folder and the builder gets a fresh round budget. Refuses empty text, any other stage, and a full
  house (the same `concurrency` rule as `create`).
- `job reject <n>`: `needs-info` or `needs-human` to `rejected`. The reason is saved as `rejection.md`
  and in the history entry, posted on the issue, and the job's PR (if any) is closed. Refuses an empty
  reason. If GitHub fails the job stays rejected and the command says what to finish by hand.
- `job summary [<n>...]`: one table (job, issue, stage, round, PR, cost, time) and a total, which is the
  API-equivalent cost of the factory's agents only, not a bill.

The moves that bring a job back to work (`needs-info -> intake`, `needs-human -> build`, and `reopen`
from `rejected`) all check for a free slot. `reopen` stays the human-only way back from `rejected`.

## Not here yet

v2's `/factory <anything>` talk mode (questions, feedback, new features) is not built: the ticket scopes
this to `run`. `job merge`, `sync`; and the approver. Reviewers are built (`docs/reviewers.md`): a job in `review` is run
with `job review-run <n>`. A repo with no reviewer agents still shows the job as `wait` at `review`, and a
job that passes review reaches `approve` and shows as `wait` there until the approver lands.
