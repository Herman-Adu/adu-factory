---
name: make-pr
description: "Commit, push and open the pull request for the current branch. Station 3 of the work chain."
argument-hint: "[issue-number]"
disable-model-invocation: true
---

# Make PR

Station 3. Run it from the worktree (or pass its absolute path to every git
command with `git -C`). REST only: `gh api`, never `gh pr` (see
`docs/agents/issue-tracker.md`).

**Be automated.** Ask only if the issue link cannot be resolved or the diff is
too large to summarise with confidence.

## 1. Context

- Run `git fetch origin main` first, so every diff below is against the current base.
- Branch: `git branch --show-current`. On `main`: stop, "switch to a feature branch".
- Issue: the digits after the `/` in `<type>/<n>-<slug>`; fetch
  `gh api "repos/{owner}/{repo}/issues/<n>"` and check the title relates to the diff.
- Diff: `git diff origin/main...HEAD --stat`, `git status --short`, `git log origin/main..HEAD --oneline`; read the diff.

## 2. Local gate before pushing

Commit any pending changes first (§3), then run `node scripts/worktree.mjs cleared` in the
worktree. (In a pnpm or yarn repo, read `pnpm run` or `yarn run` for `npm run` in this skill.) Exit `0` means `npm run verify` and the review are both on record for this
exact head, and nothing has to be started for what the branch changed: go to §4. Otherwise run only what it prints as `missing`, as below, and
run it again if more commits land before the push. Whatever the exit code, when it prints
`review: recorded (verified template re-install)`, say so in the PR body ("Code review
skipped: verified template re-install").

**`verify: missing`.** With `"review": "local"` in `worktree.config.json`, run
`npm run verify`: it records its own pass, and the `implement` rung needs it. Otherwise
run the cheap steps of the repo's `verify.steps` in `worktree.config.json`
(typecheck, lint, tests: the ones that finish in minutes, not the build or boot
checks), each as `npm run <step>`. Fix failures first. The full list runs on
GitHub once `finish-work` marks the PR ready; do not duplicate it here.

**`review: missing`.** Run `node scripts/worktree.mjs reinstall`. Exit 0 means the range is a pure
template re-install: every changed file matches the template at the SHA pinned in
`factory.lock.json`, apart from the lock, `factory/addenda/addenda.lock.json` and `docs/STATE.md`. Skip `/code-review` and say
so in the PR body ("Code review skipped: verified template re-install"); in
`copilot` mode Copilot still reviews. Any other exit, including one that could not check, means run `/code-review` on the
range, plus any repo-specific review skill the repo's `CLAUDE.md` names for it
(both agent-callable), and fix what they find before opening the PR. Review the fix commits too, then record the head with
`node scripts/worktree.mjs reviewed <head sha>` (`docs/agents/rungs.md`); `reinstall` records a whole-branch re-install itself.

**`app: missing`.** The branch changed the app, or how its environment is built, and what shows that has not been up in
this worktree, or not since the change. Run each command the line gives (when it could not read the diff, put right what it names), check the pages the diff changes, and fix what is wrong in a new
commit. Do this before the other two, a commit voids them, and
run `cleared` again until the line is gone. A re-install that `reinstall` verifies needs no server.

## 3. Commits

Skip if the tree is clean. Group by one logical context per commit; lockfile and
`package.json` changes go in their own `chore(deps)` commit. Stage explicit
files, never `-A`. Conventional Commits, subject under 50 chars, ending with the
attribution line the session gives. On a hook failure fix and make a **new**
commit; never `--amend`, never `--no-verify`.

## 4. Push and open

```bash
git push -u origin <branch>
```

Name the feature branch (`git branch --show-current`), never `HEAD`: with the
session rooted on `main`, the owner's git guardrail reads a bare `HEAD` push as
a push of `main`.

Rejected as non-fast-forward: stop and tell the user. Never force-push.

Title: a Conventional Commit, at most 72 chars after the type; the conventions
check validates it and the `<type>/<issue>-<slug>` branch. Body: fill `.github/pull_request_template.md`
exactly, WHY before WHAT; tick only what the diff satisfies; add `Closes #<n>`.

First check whether the branch already has an open PR
(`gh api -X GET "repos/{owner}/{repo}/pulls" -f head="<owner>:<branch>" -f state=open`).
If it does, push and report it; otherwise create it:

```bash
gh api "repos/{owner}/{repo}/pulls" --input <tmpfile.json>   # title, head, base=main, body, draft=true
```

Build the JSON in a temp file so newlines and backticks survive. Open it as a
**draft** (`"draft": true`): the repo's CI skips drafts and runs when
`finish-work` marks the PR ready. Copilot does not review on push: the one
review per PR is requested by hand (step 5).

## 5. No review watch

Read `review` in `worktree.config.json` (absent means `copilot`). If it is
`local`, do not request Copilot and print no "request Copilot" line. §2 already
reviewed this head; confirm with `node scripts/worktree.mjs cleared` (exit `0`), and if
commits landed since, repeat §2 for them and push. Tick the PR checklist for what the
diff satisfies, and end with this line instead:

- `PR is a draft, review is local (worktree.config.json): no Copilot review awaited; resolve-review-suggestions is not needed, so next is finish-work from the main checkout`

(The "independent review" checkbox stays unticked: a local review is not independent of the author.)
Then go to §6, reporting `Review:  local (/code-review)`, or `Review:  skipped (verified template re-install)` when `cleared` says that.

Otherwise (`copilot`): the Copilot review is one manual request per PR, made by the owner on the final
head (`docs/agents/copilot-review.md`). `make-pr` starts no Monitor, polls no
workflow run and waits for nothing: a pushed draft has no review to watch. Do not
request one either (`requested_reviewers` adds nobody).

End the station with this line, and nothing else is the end of it (`copilot` mode):

- `PR is a draft, no review requested: when the branch is final, request Copilot once from the PR's Reviewers control, then /resolve-review-suggestions <pr> in <worktree path>; to skip the review, the owner runs from the main checkout on main: node scripts/worktree.mjs finish <n> --waive-review "<reason>" --head <full 40-char head sha>` (the finish-work skill takes no waiver flags)

## 6. Report

First, record anything you found that is out of this ticket's scope, before you
report it: comment on the ticket it affects
(`gh api "repos/{owner}/{repo}/issues/<m>/comments" -f body="..."`), or file a new
issue when none covers it, and give the number in the report. A finding that lives
only in this session is lost when the terminal closes.

```
PR:      <url>
Branch:  <branch> -> main
Commits: <n>
Issue:   #<n> <title>
Review:  not requested (manual, once, on the final head)
```

Then run `node scripts/worktree.mjs rungs <n>` and paste its stdout verbatim as
the last thing in the message (`docs/agents/rungs.md`). Never compose the block by hand.

Never push to `main`. Never force. If a hook fails twice, stop and report.
