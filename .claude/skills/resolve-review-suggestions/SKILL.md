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
`gh api "repos/{owner}/{repo}/..."`, with `{owner}` and `{repo}` typed as they are.

**Run `git remote` first.** If it lists `upstream` or `github`, this station would
reply on another repo's PR: put `GH_REPO` (top of `docs/agents/issue-tracker.md`)
in front of every command here, the `node scripts/worktree.mjs` ones included.

Threads only. Top-level PR comments have no resolve action; read them for
context and summarise them in the report. Whether one is worth a code change is
decided under "Check the gate on the new head".

**Not needed in local review mode.** If `worktree.config.json` sets
`"review": "local"`, no Copilot review is coming and the rung block has no rung
for this station. Say so and stop, unless a human left an unresolved thread on
the PR: then resolve that one as below. A fix pushed there voids the gate record, so
finish with `npm run verify`, `/code-review` and any review skill `CLAUDE.md` names on the fix, then
`node scripts/worktree.mjs reviewed <head sha>` (`docs/agents/rungs.md`).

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

Every command here acts on this checkout's repo, so stop if you are given a PR
URL that names a repo other than `origin`'s.

Take the PR from an argument (digits, `#123`, or a
`github.com/<org>/<repo>/pull/<n>` URL), or from the one PR you opened or
pushed to in this conversation. Failing both, look up the current branch's
PR exactly, owner-qualified (pass `head` and `state` as fields, never
interpolated into the URL, so a branch name containing `&` or `#` survives):

```bash
gh api -X GET "repos/{owner}/{repo}/pulls" -F head="{owner}:<branch>" -f state=open --jq '[.[]|.number]'
```

Accept it only when it returns exactly one open PR. If every source yields
zero or more than one PR, ask; never guess from a branch name alone. Then:

```bash
gh api "repos/{owner}/{repo}/pulls/<n>" --jq '{number,title,state,draft,head:.head.ref,base:.base.ref}'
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
gh api "repos/{owner}/{repo}/pulls/<n>/ccr/review_threads"
```

Returns `[{resolved, outdated, path, line, comment_ids}]`. Keep
`resolved == false`. This call decides the mode for Phase 7 too:

- **200**: cloud session. Stay on CCR and REST for the whole run.
- **404**: local session. Use GraphQL, below, for the whole run.
- **Anything else** (403, 5xx): stop and report; do not assume local.

```bash
gh api graphql -F owner='{owner}' -F name='{repo}' -f query='query($owner:String!,$name:String!){repository(owner:$owner,name:$name){pullRequest(number:<n>){reviewThreads(first:100){nodes{id isResolved isOutdated path line comments(first:50){nodes{databaseId body}pageInfo{hasNextPage endCursor}}}pageInfo{hasNextPage endCursor}}}}}'
```

Keep `isResolved == false`. If `hasNextPage`, repeat with `after:"<endCursor>"` until it is false: a silent cap hides threads. Likewise, for each unresolved thread whose `comments.pageInfo.hasNextPage` is true, fetch the rest (`node(id:"<thread id>"){... on PullRequestReviewThread{comments(first:50,after:"<endCursor>"){nodes{databaseId body}pageInfo{hasNextPage endCursor}}}}`) before triage, so the latest reply is read. Record each thread's `id` against its comments' `databaseId`s; Phase 7 replies with a comment id and resolves with the thread id. The CCR route carries no bodies, so fetch them:

```bash
gh api --paginate "repos/{owner}/{repo}/pulls/<n>/comments?per_page=100" --jq '[.[] | {id, path, line, user: .user.login, body, diff_hunk}]'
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
check (in a pnpm or yarn repo, read `pnpm run` or `yarn run` for `npm run`
throughout this skill):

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
gh api "repos/{owner}/{repo}/pulls/<n>/comments/<comment_id>/replies" -f body="..."
gh api --method POST "repos/{owner}/{repo}/pulls/<n>/ccr/comments/<comment_id>/resolve"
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

## Check the gate on the new head (no re-review)

The policy is one manual Copilot review per PR, on the final head
(`docs/agents/copilot-review.md`). Do **not** wait for, or ask for, a re-review
of a fix push: it is paid for and the gate does not need it. Phase 6 commits
with the exact subject `fix: address PR review suggestions`; the gate accepts a
head that only has such commits (and update-branch merges) after the reviewed
one. With nothing pushed, the same check runs on the current head.

```bash
node scripts/worktree.mjs gate <pr> <sha>   # <sha>: the full `git rev-parse HEAD`
```

Run it once. Exit `0` is one of `ok` (Copilot reviewed the head), `ok (waived)`
(the head only merges main onto a reviewed commit) or
`ok (fix-only since reviewed <sha>)`; say which in the report. On a refusal,
do not poll and do not re-request Copilot. Report the head as not cleared,
quote the gate's line, and let the user decide: a commit that is not a fix
commit means the head needs its one review (the owner requests it), and a
review that cannot run (no credits) is the owner's waiver
(`docs/agents/copilot-review.md`), never yours.

Then read the submitted review summaries (`pulls/<n>/reviews`, `--paginate`:
neither issue comments nor thread routes return their bodies), any new plain
comment (`issues/<n>/comments`, `--paginate`) and the threads (Phase 3). Only
read them: never request or wait for another review.

- **Threads still open that you already left open**: report them and stop.
- **A plain note with no thread**: don't change code for it unless it could let
  a bad merge through, block a good one, or happen in normal use. If it could,
  fix it through Phases 5 and 6, then run the gate once more on the new head
  and report its line (no waiting, no re-request). If not, report what it said
  and why you left it.
- Never loop back for another review of your own fix push.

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
Gate on head: <sha> ok | refused (<gate line>)
Notes left:
- <what it said> — <why no change>
```

Never merge the PR, mark a draft ready, or dismiss reviews: do not call `PUT .../pulls/<n>/merge`, `gh pr merge` or any merge route. Merging is the user's act.

## Next station

`finish-work` is next only once the gate clears the current head with no
unresolved thread. Leave the PR a draft: `finish-work` marks it ready, which
starts the checks on GitHub, so this station runs only Phase 5's narrow
checks. `/finish-work` stays user-invoked.

Before reporting, confirm the worktree's `HEAD` equals the PR head SHA and
`git status --porcelain` is empty. Never report readiness from uncommitted
changes.

Then run `node scripts/worktree.mjs rungs <n>` (the issue number) and paste its
stdout verbatim as the last thing in the message (`docs/agents/rungs.md`). The
script ticks `resolve-review-suggestions` only when no thread is left open and
names the blocker otherwise; `finish-work` refuses unresolved threads. The tick
counts any review on the PR, not the head's, so when you stop without handing on,
say why just above the block: any `next: finish-work` in it does not apply.
