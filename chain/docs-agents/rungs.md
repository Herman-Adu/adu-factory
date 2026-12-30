# Rung block

The work chain runs one station per terminal session, and the person never
returns to a finished session. So every station ends by printing the rung block
as the last thing in its final message, so the next rung can be pasted into a
new terminal without a question.

**The block is printed by code, never composed.** The template lives only in
`scripts/worktree/rungs.mjs`. Run

```
node scripts/worktree.mjs rungs <issue>
```

and paste its stdout verbatim as the last thing in the final message. Do not
retype, reorder or "fix" it. A `Stop` hook (`.claude/settings.json`) refuses a
station turn whose final message lacks the `Rungs for Issue` header.

The hook waits while the station is waiting: with a subagent, workflow, shell
or monitor still in the Stop input's `background_tasks` it allows the turn to end, and it
checks the turn that runs after the task reports back. A finished task whose
report is still on the transcript's queue counts as waiting too,
if it was queued after the last typed prompt. The hook cannot tell a shell or
monitor the station waits on from a dev server or log watch left running, so a
leftover one skips the check. A teammate, cloud session, MCP task or scheduled
wakeup is not waited for, since no station starts one. A report belongs to the
station that launched the task, even after a prompt typed during the wait, unless
that station had already printed its block.

## What the script reads

| Rung | Ticked when |
|---|---|
| `start-work` | a worktree exists for the issue's branch |
| `implement` | the branch is at least one commit ahead of `origin/<base>`, both `verify` and the review are on record for its head (see below), what a changed app needs has been up (below), the worktree has no uncommitted changes, and it holds the PR head. In `copilot` mode an open PR ticks it instead. With commits ahead, an un-ticked rung names what is missing and how to record it |
| `make-pr` | a PR exists for the branch (`(PR #<pr>)`); before that the placeholder `#<PR n>` stands |
| `resolve-review-suggestions` | a PR exists, a review has landed on it, and zero review threads are unresolved (`(no threads)` or `(<n> resolved)`). Before any review it reads `(awaiting review)`; open threads name the blocker |
| `finish-work` | the PR is merged and its worktree is gone |

### The gate record

`implement` is ticked on evidence that the gates cleared the worktree's current
`HEAD`. The record (`scripts/worktree/record.mjs`) is a file in the worktree's own git
dir, so it is never committed and goes when the worktree does. Each gate holds one sha,
so a new commit un-ticks the rung until both gates are recorded again (two exceptions
once a PR is open, below).

| Gate | Recorded by | Not recorded when |
|---|---|---|
| verify | `npm run verify` itself (`pnpm run` or `yarn run` in a repo that uses it), when every step passes | the tree has uncommitted changes, or `HEAD` moved during the run. Each run first drops the previous record, so a failing re-run un-ticks the rung |
| review | `node scripts/worktree.mjs reviewed <head sha>`, run in the worktree by the agent once `/code-review`, and any repo-specific review skill `CLAUDE.md` names, has covered that commit and every finding is settled | the sha is not `HEAD`, or the tree has uncommitted changes |

A fix commit made after a review is itself unreviewed: review it (the range since the
reviewed commit is enough), then record the new head. The review half is the agent's word,
since a review skill leaves nothing a script can check: never record a review that did
not run. The one exemption is a verified template re-install:
`node scripts/worktree.mjs reinstall` records it itself, when the range it checked is the
whole branch.

`node scripts/worktree.mjs cleared`, run in the worktree, prints what is on record for
`HEAD` and exits `0` only when both are, the tree is clean and nothing has to be started for what the branch changed. It says when the review half
is the re-install exemption, which `make-pr` reports in the PR.

### The app has been up

`start-work` starts only the servers the ticket seems to need, so the real diff is checked before the rung is ticked. When the
branch changed something that has not been up and healthy in its worktree, the rung stays un-ticked, and `cleared` prints
`app: missing` and exits `1`. Both name the file and the command. Start it, then check the pages the diff changes: a gate that
never boots the app does not replace that.

| The branch changed a file under | What has to have been up |
|---|---|
| `appPaths` in `worktree.config.json` | the dev servers, once. In a repo with none, the environment, started with that commit |
| `environment.paths` | the environment, started with that commit: containers keep what they were built from |


- With no `appPaths`, every changed file counts as the app. A repo with no server and no environment is never asked.
- `dev start` and `env start` keep the record themselves, in the worktree's git dir. It says that the app was up, not that
  anyone looked: checking the pages is the agent's part. A start on an edit that is not committed yet
  does not count for the environment, so commit first. The dev servers follow the files, so theirs holds whatever is committed later. A stop voids neither.
- A verified template re-install is exempt. So is an open PR in `copilot` mode, as with the gates.

In `copilot` mode an open PR keeps `implement` ticked: later commits belong to the
resolve station, GitHub's required checks and the Copilot gate. In `local` mode no later review
comes, so the rung un-ticks again until the new head is recorded, also when someone else
pushed that head and the worktree lacks it. The exception, with a PR open, is a
clean merge of the base, which `finish` makes itself: it adds no work of the branch's own
and the PR's checks run on it.

In `local` mode `finish` and `gate` read the review half too, and count a clean merge of
the base the same way. A head it does not cover is refused, by `finish` before it marks the
PR ready, unless the owner waives it (`docs/agents/copilot-review.md`). Both fetch the PR
head themselves; the rung does not, so it stays un-ticked until the worktree holds that head.

With `"review": "local"` in `worktree.config.json` there is no `resolve-review-suggestions` rung at all, so `← next:` goes from `make-pr` to `finish-work` (`docs/agents/copilot-review.md`).

`← next:` marks the first unticked rung, and reads `none` once all are ticked. A merged PR ticks every rung before `finish-work`; with the worktree gone the script finds that PR by its branch name, so the block still prints after teardown. Thread state needs GraphQL; where that is blocked (cloud sessions) the rung reads `(review threads unreadable)` and stays unticked until the merge, failing closed.

The flow (`copilot` mode; in `local` mode `make-pr` ends with `← next: finish-work`): `make-pr` opens the PR as a draft and ends with `← next: resolve-review-suggestions` (awaiting review). The resolve station fixes threads, waits for the review of the new head, leaves the PR a draft, and with no thread left open hands to `finish-work`. If it stops without handing on, it says why. `finish-work` is one command, `node scripts/worktree.mjs finish <issue>`, which the owner can run in a terminal with no agent: it marks the PR ready, which starts the checks on GitHub, waits for them and the review, then merges and tears down. It prints the rung block last, also when it refuses.

### A ticket with no diff

A decision or research ticket changes nothing in the repo. Label it `no-diff` and the
block has three rungs, read from the issue alone:

| Rung | Ticked when |
|---|---|
| `start-work` | the issue has an assignee, or is closed |
| `work` | the issue is closed: nothing else records that the work is done |
| `close` | the issue is closed. Until then the command that closes it stands under `terminal:`; run it once the result is a comment on the issue |

`start-work` claims such a ticket and stops, and `worktree.mjs create` refuses it (exit `3`).
There is no `implement`, `make-pr` or `finish-work` for it.

A branch of the issue that has commits `origin/<base>` lacks, or a worktree, is named in a
`note:` under the rungs: either the ticket does have a diff, so take the label off and
the usual rungs are back, or the branch is a leftover. The script reads the branches of this
clone and asks `origin` for its own; when `origin` does not answer it says so
on stderr and uses the ones last fetched.

When the label cannot be read, the script says so on stderr, prints the usual rungs, and
`create` goes on.

## Rules

- **Numbers**: `start-work`, `implement` and `finish-work` take the ISSUE number;
  `resolve-review-suggestions` takes the PR number.
- **Paths** are real: the worktree and the canonical root come from git, never a
  bare skill name or a branch switch.
- Leading slashes are omitted on purpose: the station lines are a format, not
  commands to run. The exceptions are the indented commands: the one that closes a
  `no-diff` ticket (above), and those under an unticked `finish-work`, two ways to run it, meant to be pasted:
  under `terminal:`, `cd <root>; node scripts/worktree.mjs finish <issue>`;
  under `Claude Code:`, `/finish-work <issue>`, in a session at the canonical root.
  In `copilot` mode, while the PR is open and its head sha is known, a second
  line under `terminal:` shows the waiver form with the live 40-char head sha.
  Edit its `<reason>` placeholder before running it; `local` mode prints no
  waiver line here; `finish` prints that form when it refuses an unrecorded head.
- **After `finish-work`**: `finish` prints what is next
  (`node scripts/worktree.mjs next`, see `docs/agents/issue-tracker.md`). Repeat
  those lines, then end with the block for the issue just finished.
- `implement` is vendored and cannot carry this itself; the `CLAUDE.md` line
  covers it, including after its code-review fixes.
