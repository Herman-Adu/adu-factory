# Working rules

## Work chain

One issue, one worktree, one PR (a ticket labelled `no-diff` has neither:
`docs/agents/rungs.md`). The stations are user-invoked, in order:
`/start-work <n>`, `/implement <n> in <worktree path>`, `/make-pr`,
`/resolve-review-suggestions <pr>`, then `/finish-work <n>` from the main
checkout, never from inside the worktree it removes. The PR stays a draft until
`finish-work` marks it ready, which starts the checks on GitHub. It is
`node scripts/worktree.mjs finish <n>`, which also runs from a plain terminal.
Mechanics are `scripts/worktree.mjs`, configured by `worktree.config.json`;
`npm run verify` runs the steps that file lists. Where these rules or the station
skills say `npm run`, use this repo's own package manager (`pnpm run`, `yarn run`).

**Every station ends with the rung block** (`docs/agents/rungs.md`): each
station runs in its own terminal and the user never returns to a finished one.
The block is printed by code, never composed: run
`node scripts/worktree.mjs rungs <issue>` and paste its stdout verbatim as the
last thing in the final message. A `Stop` hook refuses a station turn without
it. `/implement` is vendored and cannot carry this itself, so this rule covers
it, including after its code-review fixes.

**`implement` is ticked on evidence, not on commits.** End it with everything
committed, then in the worktree: `npm run verify` (records its own pass),
`/code-review` and any review skill this file names, and once every finding is
settled `node scripts/worktree.mjs reviewed <head sha>`. A later commit voids
both. Before those, run `node scripts/worktree.mjs cleared`: on `app: missing`, start
the server it names and check the pages the diff changes. Never record a review that did not run. Rules: `docs/agents/rungs.md`.

## Best practice, not inference

Implement the established best-practice solution: the documented idiom of the
language, framework or tool in use, as its own docs or the research skill show
it. Never settle for what merely works, and never copy a pattern you inferred
from nearby code or from memory: the codebase may not have the best practice yet,
so a neighbouring pattern is evidence of habit, not of correctness. A workaround
(a boolean check where `expect(...).not.toMatch` is the idiom) is a defect, not
a fallback.

When the right idiom is missing, build it where it belongs: extend the shared
helper, add the missing support, then use it. When you cannot confirm the best
practice from a primary source, say so and either look it up or ask; do not
guess and present the guess as the standard.

## Agent skills

- Issue tracker: GitHub issues, driven through `gh api` (REST). See
  `docs/agents/issue-tracker.md`.
- Triage labels: `docs/agents/triage-labels.md`.
- Domain docs: `docs/agents/domain.md`.
- The station skills and the vendored skills in `.claude/skills/` are
  installed from the adu-factory template (`factory.lock.json`). Never edit
  them in place: `npm run skills:check` fails on drift. Upgrade by
  re-running the template's install, or in a repo made from a template that
  ships them, by that template's sync.
