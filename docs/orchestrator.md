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

## Not here yet

v2's `/factory <anything>` talk mode (questions, feedback, new features) is not built: the ticket scopes this to `run`, and feedback needs `job feedback`, which is filed separately. A `needs-human` job is listed as `wait` until then. The `needs-human -> build` and `reopen` moves do not check for a free slot yet.

`job merge`, `sync`, `feedback`, `reject`, `summary`; reviewers and the approver. Until they land, a job
reaches `review` and shows as `wait`, not failed.
