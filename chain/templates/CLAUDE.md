# Working rules

## Work chain

One issue, one worktree, one PR. The stations are user-invoked, in order:
`/start-work <n>`, `/implement <n> in <worktree path>`, `/make-pr`,
`/resolve-review-suggestions <pr>`, then `/finish-work <n>` from the main
checkout, never from inside the worktree it removes. The PR stays a draft until
`finish-work` marks it ready, which starts the `verify` check on GitHub. It is
`node scripts/worktree.mjs finish <n>`, which also runs from a plain terminal.
Mechanics are `scripts/worktree.mjs`, configured by `worktree.config.json`;
`npm run verify` runs the steps that file lists.

**Every station ends with the rung block** (`docs/agents/rungs.md`): each
station runs in its own terminal and the user never returns to a finished one.
The block is printed by code, never composed: run
`node scripts/worktree.mjs rungs <issue>` and paste its stdout verbatim as the
last thing in the final message. A `Stop` hook refuses a station turn without
it. `/implement` is vendored and cannot carry this itself, so this rule covers
it, including after its code-review fixes.

## Agent skills

- Issue tracker: GitHub issues, driven through `gh api` (REST). See
  `docs/agents/issue-tracker.md`.
- Triage labels: `docs/agents/triage-labels.md`.
- Domain docs: `docs/agents/domain.md`.
- The station skills and the vendored skills in `.claude/skills/` are
  installed from the adu-factory template (`factory.lock.json`). Never edit
  them in place: `npm run skills:check` fails on drift. Upgrade by
  re-running the template's install.
