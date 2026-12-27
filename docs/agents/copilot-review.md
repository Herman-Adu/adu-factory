# Copilot review: policy and the merge gate

Copilot code review is paid per review. The policy is **one manual Copilot
review per PR, on the final head, and no paid re-review after
`/resolve-review-suggestions` fixes.**

## Review mode: `copilot` or `local`

One owner setting in `worktree.config.json`: `"review": "copilot" | "local"`.
Absent means `copilot`, today's behaviour. The owner sets it once; agents never
change it and never waive a review themselves.

- `copilot`: everything below applies, except the `local` mode section.
- `local`: for a repo with Copilot review switched off. `make-pr` runs `/code-review`
  and any repo-specific review skill its `CLAUDE.md` names before it pushes, unless the
  head is already on record as reviewed (`docs/agents/rungs.md`), ticks the PR
  checklist, and asks for no Copilot review. `gate` and `finish` wait for none, but
  they refuse a head with no review on record (next section). For a recorded head the
  gate prints `ok (local review)` and posts one PR comment per head naming the user and
  sha; if it cannot post it, the gate refuses. `resolve-review-suggestions` is not needed, and the rung block has no
  rung for it, so `next` goes from `make-pr` to `finish-work`. Open threads from
  a human still block `finish`.

A local review is not independent of the author: the same agent that wrote the
change ran it. In the PR template, a repo in `local` mode should reword the
"independent review" checkbox to say the review was local (for example "Local
review run (`/code-review`); not independent of the author"), and tick it only
for that.

## What the gate accepts (`local` mode)

`gate` and `finish` read the review half of the gate record in the branch's worktree
(`docs/agents/rungs.md`). A head passes when:

- a review is on record for it; or
- it only merges the base branch, cleanly, into a commit that has one: `finish` makes
  such a merge when the branch is behind; or
- the owner waived it (`ok (waived by owner)`), for when no review can run. The flags and
  limits are the ones under "The owner's waiver" below.

Anything else is refused, such as a commit pushed after the review or from elsewhere.
`finish` refuses it before it updates the branch or marks the PR ready, and its `next:`
line has the commands: review the head, then `node scripts/worktree.mjs reviewed <sha>` in
the worktree. The verify half is not asked for: GitHub's required checks run on the head.

When `finish` has to update a branch whose head was waived, the waiver does not cover the
new head. It stops with the PR still a draft and prints the waiver form for the new sha.

## What the gate accepts (`copilot` mode)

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
  the required checks on the final head.

## No review watch in make-pr (`copilot` mode)

`make-pr` pushes a draft and stops: no Monitor, no polling, no deadline, and the
Stop hook asks only for the rung block. Copilot does not review on push, and a
draft is not reviewed, so there is nothing to watch. The owner requests the one
review by hand from the PR's Reviewers control once the branch is final.

## The owner's waiver

When the review cannot run (in `copilot` mode, no credits), the owner waives it for one head:

```bash
node scripts/worktree.mjs gate <pr> <full-head-sha> --waive-review "<reason>"
node scripts/worktree.mjs finish <issue> --waive-review "<reason>" --head <full-head-sha>
```

- Refused unless the authenticated GitHub user is a repository admin, and
  unless the reason is non-empty.
- Valid only for the sha given. A later push is refused.
- Prints `ok (waived by owner)` and posts the user, sha and reason as a PR
  comment. If the comment cannot be posted, the waiver is not granted.
- Agents never waive on their own: the owner decides and types it.

## Cost

One data point: a PR of 10 files, +64/-26, cost 68.17 credits, about $0.68.
December 2026 Copilot review spend was $191 gross.
