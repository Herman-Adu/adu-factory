---
name: finish-work
description: "Land an open PR: wait for the gate, merge (squash), tear down the worktree and local branch, sync main, confirm the deploy. Station 6, the mirror of start-work."
argument-hint: "<issue-number | pr-number | branch>"
disable-model-invocation: true
---

# Finish Work

Station 6. Merges to `main` and removes the worktree, so it is user-invoked.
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

Also stop when the main checkout is not on `main` (`git branch --show-current`), since step 6 pulls it, and refuse on `main` or a detached HEAD with no argument.

## 2. Resolve the PR and branch

- Digits: try `gh api repos/{owner}/{repo}/pulls/<n>`. A 404, or an object with no
  `head`, means it is an issue number: find the branch with
  `git worktree list --porcelain` (`<type>/<n>-*`), then
  `gh api -X GET repos/{owner}/{repo}/pulls -f head="<owner>:<branch>" -f state=all`.
  When the worktree is already gone (a re-run after partial teardown), list
  `pulls?state=all` and pick the PRs whose `head.ref` starts `<type>/<n>-`.
- A branch: the same head lookup. Exactly one PR or ask. Never probe an issue
  number as a PR via `number`: it resolves on issues too.
- Read the state first. `merged`: skip to 5, but first run the worktree check from step 3.4 (clean, and `HEAD` equals the PR's head SHA); a mismatch means later work lives there, so stop and ask. With the worktree gone, check the local branch tip (`git rev-parse <branch>`) against the PR head SHA the same way; an absent branch is fine. A PR merged earlier in the chain still has a worktree and branch to tear down. `closed` unmerged: stop and ask.

## 3. Gate

All three must hold on the **head SHA about to merge**:

1. Check runs `verify` and `conventions` completed with `success`
   (`gh api repos/{owner}/{repo}/commits/<sha>/check-runs`). Poll every ~30 s;
   never merge on a partial result or a stale SHA. `mergeStateStatus` `BEHIND`:
   `gh api -X PUT repos/{owner}/{repo}/pulls/<n>/update-branch`, then wait for the
   new head's runs.
2. Copilot has reviewed **this head**. GitHub cannot enforce this, so this
   station does: `node scripts/worktree.mjs gate <pr> <head SHA>`; merge only on
   exit `0` (exit `3` refuses, and any other failure is a refusal too). The SHA
   pins the head, so the gate and step 4 clear the same commit. Reviews take a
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
3. No unresolved review thread, listed exactly as `resolve-review-suggestions`
   Phase 3 does (CCR route in cloud sessions, paginated GraphQL locally).
   Unresolved threads: stop and run `resolve-review-suggestions <pr>`; this station
   does not resolve them.
4. The worktree holds nothing the PR lacks: `git -C "<worktree>" status --porcelain`
   is empty and `git -C "<worktree>" rev-parse HEAD` equals the PR head SHA.
   Check this now: removal in step 5 comes after the irreversible merge.

A red check is a verdict: report which one and stop. Do not retry blindly.

## 4. Merge

```bash
gh api -X PUT repos/{owner}/{repo}/pulls/<n>/merge -f merge_method=squash -f commit_title="<PR title>" -f sha=<head SHA the gate cleared>
```

`sha` makes GitHub refuse the merge if the head moved since the gate.

Squash only (the ruleset forbids anything else); the commit title is the PR
title. Never merge a PR the gate has not cleared.

## 5. Tear down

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

## 6. Sync and confirm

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

## 7. Report

```
PR:        #<n> merged as <sha>
Issue:     #<n> closed | still open (<why>)
Worktree:  removed <path>
Branches:  local <deleted|kept: why>, remote <gone|present>
Deploy:    <success|pending|failed|no deploy status>
Ports:     <dev port> <free|held by pid <n>|no devServer>, shared services left running
```

Then close the chain as `docs/agents/rungs.md` says: no block, but offer the
next issue and print its `start-work #<n>` rung, real number filled in.
