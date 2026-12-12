# Copilot review: policy and the merge gate

Copilot code review is paid per review. The policy is **one manual Copilot
review per PR, on the final head, and no paid re-review after
`/resolve-review-suggestions` fixes.**

## What the gate accepts

`node scripts/worktree.mjs gate <pr> <sha>` (run by `finish-work`) passes when:

- Copilot has a standing review of the head; or
- the head only merges the base branch into a reviewed commit (`ok (waived)`); or
- **fix-only:** Copilot has a standing review of an earlier commit R, R is an
  ancestor of the head, and every commit after R is either a fix commit
  (subject exactly `fix: address PR review suggestions`, one parent) or a clean
  update-branch merge. The line reads `ok (fix-only since reviewed <R>)` and
  lists the commit count and changed files. A rebase or force-push, any other
  commit, or any git failure refuses.
  Known limit: anyone can type that subject. `finish-work` still waits for
  `verify` on the final head.

## No review watch in make-pr

`make-pr` pushes a draft and stops: no Monitor, no polling, no deadline, and the
Stop hook asks only for the rung block. Copilot does not review on push, and a
draft is not reviewed, so there is nothing to watch. The owner requests the one
review by hand from the PR's Reviewers control once the branch is final.

## When Copilot cannot review (no credits)

The owner waives the review for one head:

```bash
node scripts/worktree.mjs gate <pr> <full-head-sha> --waive-review "<reason>"
node scripts/worktree.mjs finish <issue> --waive-review "<reason>" --head <full-head-sha>
```

- Refused unless the authenticated GitHub user is a repository admin, and
  unless the reason is non-empty.
- Valid only for the sha given. A later push is refused as `head moved`.
- Prints `ok (waived by owner)` and posts the user, sha and reason as a PR
  comment. If the comment cannot be posted, the waiver is not granted.
- Agents never waive on their own: the owner decides and types it.

## Cost

One data point: a PR of 10 files, +64/-26, cost 68.17 credits, about $0.68.
December 2026 Copilot review spend was $191 gross.
