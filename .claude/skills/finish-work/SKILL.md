---
name: finish-work
description: "Land an open PR: mark it ready, wait for Verify and the gate, merge (squash), tear down the worktree and local branch, sync main, confirm the deploy. Station 5, the mirror of start-work."
argument-hint: "<issue-number | pr-number | branch>"
disable-model-invocation: true
---

# Finish Work

Station 5. Merges to `main` and removes the worktree, so it is user-invoked.
REST for PR and issue calls (`gh api`). Run it from the **main checkout, on `main`**.

## 1. Refuse if standing in the thing you would delete

First action, no `cd` anywhere:

```bash
[ "$(git rev-parse --git-dir)" != "$(git rev-parse --git-common-dir)" ]
```

True means the cwd is a linked worktree: abort. A `cd` does not persist between
tool calls, so do not print one. Print `node scripts/worktree.mjs root` and the
one command to run from a session opened there: `/finish-work <branch>`, real
values filled in. `worktree.mjs cleanup` refuses the same case on its own; this
check fires earlier, before any CI wait or merge.

Also stop when the main checkout is not on `main` (`git branch --show-current`), since step 8 pulls it, and refuse on `main` or a detached HEAD with no argument.

## 2. Resolve the PR and branch

- Digits: try `gh api repos/{owner}/{repo}/pulls/<n>`. A 404, or an object with no
  `head`, means it is an issue number: find the branch with
  `git worktree list --porcelain` (`<type>/<n>-*`), then
  `gh api -X GET repos/{owner}/{repo}/pulls -f head="<owner>:<branch>" -f state=all`.
  When the worktree is already gone (a re-run after partial teardown), list
  `pulls?state=all` and pick the PRs whose `head.ref` starts `<type>/<n>-`.
- A branch: the same head lookup. Exactly one PR or ask. Never probe an issue
  number as a PR via `number`: it resolves on issues too.
- Read the state first. `merged`: skip to 7, but first check that the worktree is clean and its `HEAD` equals the PR's head SHA, without pulling (the merge deleted the remote branch); a mismatch means later work lives there, so stop and ask. With the worktree gone, check the local branch tip (`git rev-parse <branch>`) against the PR head SHA the same way; an absent branch is fine. A PR merged earlier in the chain still has a worktree and branch to tear down. `closed` unmerged: stop and ask.

## 3. Refuse before starting Verify

Both cheap, so a PR that cannot merge never starts a CI run:

- The worktree holds nothing the PR lacks: `git -C "<worktree>" status --porcelain`
  is empty and, after `git -C "<worktree>" pull --ff-only` (an earlier run may have
  updated the branch), `git -C "<worktree>" rev-parse HEAD` equals the PR head SHA.
  Check this now: removal in step 7 comes after the irreversible merge.
- No unresolved review thread, listed exactly as `resolve-review-suggestions`
  Phase 3 does (CCR route in cloud sessions, paginated GraphQL locally).
  Unresolved threads: stop and run `resolve-review-suggestions <pr>`; this station
  does not resolve them.

## 4. Update, mark ready and wait for Verify

First bring a branch that is behind up to date, before marking a draft ready, so
only one Verify run starts. It is behind when this prints more than `0`:

```bash
gh api repos/{owner}/{repo}/compare/main...<head SHA> --jq .behind_by
```

Then run `gh api -X PUT repos/{owner}/{repo}/pulls/<n>/update-branch`. The head
moves after the call returns: re-read the PR until `head.sha` changes, run
`git -C "<worktree>" pull --ff-only`, and use the new SHA from here on. On a draft only, before marking
ready, wait (at most 2 minutes) for the `checks` command below, run on the new SHA, to
say `verify was skipped`: a draft run that appears late would cancel the real one.
A PR that is already ready (a retry) goes straight to polling the checks: its update
starts the real run.

A draft's `verify` check was skipped. Marking it ready starts the real run. When `gh api repos/{owner}/{repo}/pulls/<n>` shows
`draft: true` (`<node id>` is that response's `node_id`):

```bash
gh api graphql -f query='mutation{markPullRequestReadyForReview(input:{pullRequestId:"<node id>"}){pullRequest{isDraft}}}'
```

There is no REST route. A cloud session blocks GraphQL (HTTP 403): use a GitHub
tool the session offers for this, or ask the user to press **Ready for review**
on the PR page. Either way continue only once `draft` reads `false`.

Then poll the checks on the head SHA about to merge:

```bash
node scripts/worktree.mjs checks <head SHA>
```

Check runs `verify` and `conventions` must both read `success`; a skipped row is
never a pass. Exit `0`: go on. `wait:` (or an error): poll every ~30 s. `fail:`:
a red check is a verdict, so report which one and stop. Do not retry blindly.
**Deadline: 20 minutes**, run as a background watch (the Monitor tool,
`timeout_ms` `1500000`) that counts it itself. Still `skipped` at the deadline:
the repo's CI workflow does not run `verify` on `ready_for_review`; say so.

Verify is not run locally. After a red one the PR stays ready: the fix is
committed and pushed in the worktree, then `resolve-review-suggestions <pr>`,
then this station again.

## 5. Gate

Both must hold on the same **head SHA**, after its checks passed:

1. Copilot has reviewed **this head**. GitHub cannot enforce this, so this
   station does: `node scripts/worktree.mjs gate <pr> <head SHA>`; merge only on
   exit `0` (exit `3` refuses, and any other failure is a refusal too). The SHA
   pins the head, so the gate and step 6 clear the same commit. Reviews take a
   few minutes per push: re-run every ~30 s for at most 15 minutes, then stop and
   ask the user, who decides whether to merge without it. `cannot tell` polls the
   same way. If the gate says `never requested`, or that Copilot's run `ended in`
   a failure, stop polling: ask the owner to
   re-request Copilot from the PR's Reviewers control (the `requested_reviewers`
   API returns 200 and adds nobody), re-run the gate once they have, and if it
   still says either, ask the user. A waiver
   applies to that head only, never as a standing rule. The gate prints
   `ok (waived)` for an `update-branch` merge commit; say so in the report.
   The rule and its waivers live in `scripts/worktree/gate.mjs`.
2. Still no unresolved review thread (step 3): a review can land while Verify runs.

## 6. Merge

```bash
gh api -X PUT repos/{owner}/{repo}/pulls/<n>/merge -f merge_method=squash -f commit_title="<PR title>" -f sha=<head SHA the gate cleared>
```

`sha` makes GitHub refuse the merge if the head moved since the gate.

Squash only (the ruleset forbids anything else); the commit title is the PR
title. Never merge a PR the gate has not cleared. A refusal because `main` moved
again goes back to step 4.

## 7. Tear down

From the main checkout:

```bash
node scripts/worktree.mjs cleanup <branch>
```

Stops that worktree's dev server (the pid file, then any listener on the dev port whose
command line names this worktree; a process from another checkout is never touched),
waits for the port to free, removes the worktree (a dirty tree is refused,
never forced), deletes the local branch with `git branch -d`, and prunes. The
remote branch auto-deletes on merge. A squash merge can make `-d` refuse a branch
that is fully merged: report it and give the user the command; never `-D`.

## 8. Sync and confirm

```bash
git checkout main && git pull --ff-only
git ls-remote --heads origin          # only main
gh api repos/{owner}/{repo}/commits/<merge-sha>/status --jq .state   # deploy status, if the repo has one
```

If the repo deploys on merge, poll the status on the merge commit for at most 5
minutes before calling it deployed. If the repo posts no status, report "no deploy
status" and stop waiting.

Then, only when the config has a `devServer`, confirm its port is free:

```bash
node scripts/worktree.mjs port
```

Exit `0` is free. Exit `3` names the holder (pid, command line, owner): report it,
do not kill it. A service shared by every worktree (a database, a back end the
repo's `CLAUDE.md` names) is never stopped by teardown: say it was left running.

## 9. Report

```
PR:        #<n> merged as <sha>
Verify:    passed on <head SHA> | not checked (already merged)
Issue:     #<n> closed | still open (<why>)
Worktree:  removed <path>
Branches:  local <deleted|kept: why>, remote <gone|present>
Deploy:    <success|pending|failed|no deploy status>
Ports:     <dev port> <free|held by pid <n>|no devServer>, shared services left running
```

Then close the chain as `docs/agents/rungs.md` says: offer the next issue and
print its `start-work #<m>` rung, real number filled in. Last, run
`node scripts/worktree.mjs rungs <n>` (the issue number, from the branch name)
and paste its stdout verbatim as the last thing in the message. It works with the
worktree gone. A run that stops early ends with the block too.
