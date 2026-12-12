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
  `gh api repos/{owner}/{repo}/issues/<n>` and check the title relates to the diff.
- Diff: `git diff origin/main...HEAD --stat`, `git status --short`, `git log origin/main..HEAD --oneline`; read the diff.

## 2. Local gate before pushing

Run the cheap steps of the repo's `verify.steps` in `worktree.config.json`
(typecheck, lint, tests: the ones that finish in minutes, not the build or boot
checks), each as `npm run <step>`. Fix failures first. The full list runs on
GitHub once `finish-work` marks the PR ready; do not duplicate it here.

Commit any pending changes first (§3): the check reads `HEAD` and refuses a dirty tree. Then run `node scripts/worktree.mjs reinstall`, and run it again if more commits land before the push. Exit 0 means the range is a pure
template re-install: every changed file matches the template at the SHA pinned in
`factory.lock.json`, apart from the lock and `docs/STATE.md`. Skip `/code-review` and say
so in the PR body ("Code review skipped: verified template re-install"); Copilot still
reviews. Any other exit, including one that could not check, means run `/code-review` on the
range, plus any repo-specific review skill the repo's `CLAUDE.md` names for it
(both agent-callable), and fix what they find before opening the PR.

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
(`gh api -X GET repos/{owner}/{repo}/pulls -f head="<owner>:<branch>" -f state=open`).
If it does, push and report it; otherwise create it:

```bash
gh api repos/{owner}/{repo}/pulls --input <tmpfile.json>   # title, head, base=main, body, draft=true
```

Build the JSON in a temp file so newlines and backticks survive. Open it as a
**draft** (`"draft": true`): the repo's `verify` check skips drafts and runs when
`finish-work` marks the PR ready. Copilot reviews on push (a workflow, not a
request: `requested_reviewers` returns 200 and adds nobody), and reviews a draft
only where the branch ruleset has review of draft pull requests turned on.

## 5. Watch the review (before the report)

Start a background watch on the Copilot review workflow run (select it by its
`path`, below) for the pushed head SHA, with the Monitor tool, before you write the report. Poll
`gh api -X GET repos/{owner}/{repo}/actions/runs -f head_sha=<sha>` (`-X GET`
matters: `-f` alone makes it a POST) until that run is `completed`, then count
the unresolved review threads. The Stop hook refuses a `make-pr` turn that
pushed but started no such watch (an abort before the push, such as on `main`,
has nothing to watch).

Pick the run by its `path`, `dynamic/agents/copilot-pull-request-reviewer`
(its name is `Running Copilot Code Review`): one
that fails at startup is named `dynamic`, so a match on the name alone misses it.

**Deadline: 20 minutes from the start of the watch**, which you start straight
after the push. The watch command counts it down itself, treats a failed poll as
"keep polling", and at the deadline prints what its last poll saw and exits. Set
the Monitor's `timeout_ms` to `1500000` (25 minutes), past the 20-minute
deadline, so the command speaks first. Once the watch has ended, report and finish the station: one watch
per push.

A `completed` run is not a clean review: a failed or cancelled run is also
`completed`. Check the run's `conclusion` is `success` and that
`gh api repos/{owner}/{repo}/pulls/<pr>/reviews` holds a non-dismissed Copilot
review whose `commit_id` is the pushed SHA.

When the watch ends, however it ends, tell the user one of these lines, and
nothing else is the end of this station:

- `N unresolved threads: run /resolve-review-suggestions <pr> in <worktree path>`
- `Review clean, no conversations to resolve: finish-work can run`: only with a
  `success` conclusion, a submitted review for the pushed SHA, and zero threads
- `Review run failed (<conclusion>)`
- `No Copilot review submitted for <sha>`
- `Review unavailable: no review run for <sha>`: the last poll found no run. Add
  that the ruleset may not have Copilot review of draft pull requests turned on
- `Review unavailable: run for <sha> not completed`: the last poll found it
  unfinished
- `Review unavailable: could not watch the run for <sha>`: the last poll failed,
  or the watch ended without printing a case

A failed, missing or unavailable review is never clean.

## 6. Report

```
PR:      <url>
Branch:  <branch> -> main
Commits: <n>
Issue:   #<n> <title>
Review:  watching for the Copilot review of <sha>
```

Then run `node scripts/worktree.mjs rungs <n>` and paste its stdout verbatim as
the last thing in the message (`docs/agents/rungs.md`). Never compose the block by hand.

Never push to `main`. Never force. If a hook fails twice, stop and report.
