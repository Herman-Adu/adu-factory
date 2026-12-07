---
name: resolve-review-suggestions
description: >
  Fix and resolve the unresolved review threads on a GitHub pull request,
  from Copilot or a human. Run it after pushing a PR and whenever a review
  lands threads. GitHub only.
argument-hint: "[pr-number | pr-url] [in <absolute worktree path>]"
---

# Resolve Review Suggestions

Load the unresolved review threads on a PR, implement the ones that hold,
push, and resolve only those. Leave the rest open and report them.

**Two environments, detected once in Phase 3.** CCR is the Claude Code
cloud session's REST route set. In cloud sessions GraphQL is blocked
(`gh api graphql`, `gh pr view`, `gh pr checkout` return HTTP 403), so the
thread phases use the CCR routes. In local sessions the CCR routes return
404 and GraphQL works. Everything else is
`gh api repos/{owner}/{repo}/...` — see `docs/agents/issue-tracker.md`.

Threads only. Top-level PR comments have no resolve action; read them for
context and summarise them in the report. Whether one is worth a code change is
decided under "Wait for the review of the new head".

**Be automated.** Ask only when no single PR can be identified, the
worktree has unrelated dirty changes, a thread needs a product decision, or no
review arrives.

## Phase 0 — Where to work

The argument may end in `in <absolute worktree path>`. Then every `git`,
`npm` and file edit in this run happens in that worktree: `git -C "<path>"`,
or one `cd "<path>" && ...` per command (a `cd` does not persist), and edits use
absolute paths under it. Never check out or edit anything in the main checkout,
so the whole chain runs from the repo root with no branch switching. Confirm
`git -C "<path>" branch --show-current` matches the PR head in Phase 1 and stop
if it does not. With no path, work in the current directory as before.

## Phase 1 — Resolve the PR

Take the PR from an argument (digits, `#123`, or a
`github.com/<org>/<repo>/pull/<n>` URL), or from the one PR you opened or
pushed to in this conversation. Failing both, look up the current branch's
PR exactly, owner-qualified (pass `head` and `state` as fields, never
interpolated into the URL, so a branch name containing `&` or `#` survives):

```bash
gh api -X GET repos/{o}/{r}/pulls -f head="{o}:<branch>" -f state=open --jq '[.[]|.number]'
```

Accept it only when it returns exactly one open PR. If every source yields
zero or more than one PR, ask; never guess from a branch name alone. Then:

```bash
gh api repos/{o}/{r}/pulls/<n> --jq '{number,title,state,draft,head:.head.ref,base:.base.ref}'
```

Abort if the PR is closed or merged. A draft is fine; leave it a draft.

## Phase 2 — Prepare the branch

```bash
git status --short
git branch --show-current
```

With a Phase 0 path, the branch is already checked out there: do not switch.
Otherwise switch only when the worktree is clean (`git fetch origin <head>` then
`git checkout <head>` — in cloud sessions `gh pr checkout` is GraphQL and will 403). If there
are unrelated changes, stop and say so. Never stash the user's work.

## Phase 3 — Load unresolved threads

```bash
gh api repos/{o}/{r}/pulls/<n>/ccr/review_threads
```

Returns `[{resolved, outdated, path, line, comment_ids}]`. Keep
`resolved == false`. This call decides the mode for Phase 7 too:

- **200**: cloud session. Stay on CCR and REST for the whole run.
- **404**: local session. Use GraphQL, below, for the whole run.
- **Anything else** (403, 5xx): stop and report; do not assume local.

```bash
gh api graphql -f query='{repository(owner:"{o}",name:"{r}"){pullRequest(number:<n>){reviewThreads(first:100){nodes{id isResolved isOutdated path line comments(first:50){nodes{databaseId body}pageInfo{hasNextPage endCursor}}}pageInfo{hasNextPage endCursor}}}}}'
```

Keep `isResolved == false`. If `hasNextPage`, repeat with `after:"<endCursor>"` until it is false: a silent cap hides threads. Likewise, for each unresolved thread whose `comments.pageInfo.hasNextPage` is true, fetch the rest (`node(id:"<thread id>"){... on PullRequestReviewThread{comments(first:50,after:"<endCursor>"){nodes{databaseId body}pageInfo{hasNextPage endCursor}}}}`) before triage, so the latest reply is read. Record each thread's `id` against its comments' `databaseId`s; Phase 7 replies with a comment id and resolves with the thread id. The CCR route carries no bodies, so fetch them:

```bash
gh api --paginate "repos/{o}/{r}/pulls/<n>/comments?per_page=100" --jq '[.[] | {id, path, line, user: .user.login, body, diff_hunk}]'
```

`--paginate` matters: the default page is 30 comments, and a join against a partial list loses author and diff context. Join on `comment_ids` (in GraphQL mode, on the thread's comment `databaseId`s, which are the same numbers as REST comment `id`s). Read the referenced code at each `path:line`.

## Phase 4 — Triage, and verify before you believe

Classify each thread:

- **Implement** — concrete, in scope, safely fixable now.
- **Already addressed** — the current code satisfies it. A reviewer races
  pushes: a comment can describe code that no longer exists. Check the file
  as it stands before believing either the comment or yourself.
- **Not relevant** — obsolete, out of scope, against a documented rule in
  `CLAUDE.md`, or a duplicate.
- **Needs user** — ambiguous, or a product decision.

**Reproduce the defect before fixing it, and re-verify after.** A reviewer's
claim is a hypothesis. So is your fix: confirm the repro with a measurement,
not a reading. A test harness that races initialisation will report a bug
that is not there and a fix that did not work — wait on a readiness
condition, never a fixed sleep.

Never resolve **Not relevant** or **Needs user**. List them with the comment
URL and a one-line reason.

## Phase 5 — Implement

Keep edits tightly scoped to the feedback. Then run the narrowest useful
check:

```bash
npm run typecheck
```

Run the `verify.steps` from `worktree.config.json` that the change can affect
(`npm run <step>`), narrowest first. Anything visual is verified by looking, at
rest, mid-motion, scrolled, with reduced motion, and at 320px wide. A screenshot
is the evidence; an assumption is not.

## Phase 6 — Commit and push

Stage explicit files. Never `git add -A` here — the point is a tight diff.

```bash
git add <file...>
git commit -m "fix: address PR review suggestions"
git push
```

If hooks fail, fix and recommit. Do not bypass them.

## Phase 7 — Resolve what was addressed

Only **Implement** and **Already addressed**, and only after verifying the
fix is in the pushed branch. Reply first, so the thread records why:

```bash
gh api repos/{o}/{r}/pulls/<n>/comments/<comment_id>/replies -f body="..."
gh api --method POST repos/{o}/{r}/pulls/<n>/ccr/comments/<comment_id>/resolve
```

Locally (CCR 404), resolve with GraphQL using the thread `id`:

```bash
gh api graphql -f query='mutation{resolveReviewThread(input:{threadId:"<id>"}){thread{isResolved}}}'
```

Re-read the threads afterwards (same route you loaded them from) and confirm `resolved` (CCR) or `isResolved` (GraphQL) actually
flipped. A 200 from a route is not proof the state changed — requesting
Copilot as a reviewer returns 200 and silently adds nobody.

Never resolve a thread because it is inconvenient or you disagree. If it was
not fixed or verified as already fixed, it stays open.

## Wait for the review of the new head

A fix push gets a new review, which can open new threads. After the push, wait
for the review of the new head before verifying. With nothing pushed, the same
check runs on the current head.

```bash
node scripts/worktree.mjs gate <pr> <sha>   # <sha>: the full `git rev-parse HEAD`
```

Exit `0` means the review is in. `ok (waived)` is also exit `0`: the head only
merges main onto a reviewed commit, so say that in the report. On anything else,
act on the gate's line as follows. Where this differs from the advice the line
prints, follow this:

- `keep waiting` (pending, or `cannot tell`): poll every ~30 s.
- `never requested`: in the first 5 minutes of the watch the run may not be
  listed yet, so keep polling. After that, stop.
- `ended in` (Copilot's run failed): stop.
- `head moved`: GitHub can lag a push, so keep polling for those 5 minutes. If
  the PR head is still another commit, someone else pushed: update the worktree
  and start a new watch on that head.
- Any other refusal or error: keep polling.

**Deadline: 20 minutes from the start of the watch**, which you start on
reaching this section. Run the poll
as a background watch (the Monitor tool, `timeout_ms` `1500000`) whose command
counts the deadline itself, and prints the gate's last line (`2>&1`: errors go to stderr) when it exits.

When you stop without a review, do not verify: report the head as unreviewed,
quote the gate's line, and let the user decide. For `never requested` or
`ended in`, ask them to re-request Copilot from the PR's Reviewers control, then
start one new watch. A head with no review is never clean.

When the review is in, load the threads (Phase 3) and read the review's summary
and any new plain comment (`pulls/<n>/reviews`, `issues/<n>/comments`, both with `--paginate`):

- **New unresolved threads**: run Phases 3 to 7 again, then wait for the next
  head.
- **Only threads you already left open**: report them and stop without verify.
- **No unresolved threads, only a summary note or plain comment**: don't change
  code for it unless it could let a bad merge through, block a good one, or
  happen in normal use. If it could, fix it through Phases 5 and 6 and wait for
  the next head. If not, report what it said and why you left it, then verify.
- **No unresolved threads and no note**: verify.

## Report

```text
PR: <url>
Branch: <head>
Implemented: <n>   Already addressed: <n>   Resolved on GitHub: <n>
Left open:
- <url> — <reason>
Needs user:
- <url> — <question>
Validation:
- <command>: pass | fail | not run (<reason>)
Pushed: <commit or "no changes">
Review of head: <sha> in | none (<gate line>)
Notes left:
- <what it said> — <why no change>
```

Never merge the PR, mark a draft ready, or dismiss reviews: do not call `PUT .../pulls/<n>/merge`, `gh pr merge` or any merge route. Merging is the user's act.

## Next station

End the report by running `/verify <worktree path>` (it is agent-callable) on
the **pushed** head, only once the review of the current head is in with no
unresolved thread. Verify only counts for what the PR contains:

- If verify needs a fix, the fix goes back through Phase 5 (validate), Phase 6
  (commit, push, wait for the review), then verify runs again. Never report
  readiness from uncommitted changes.
- Before reporting, confirm the verified worktree's `HEAD` equals the PR head
  SHA and `git status --porcelain` is empty.

Then run `node scripts/worktree.mjs rungs <n>` (the issue number) and paste its
stdout verbatim as the last thing in the message (`docs/agents/rungs.md`). The
script ticks `resolve-review-suggestions` only when no thread is left open and
names the blocker otherwise; `finish-work` refuses unresolved threads. The tick
counts any review on the PR, not the head's, so when you stop without verify, say
why just above the block: any `next: verify` in it does
not apply.

A green verify on a matching head plus a clean PR means the PR is ready for the
user to merge. `/finish-work` stays user-invoked.
