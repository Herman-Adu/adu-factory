# adu-factory: working rules

## Work chain

One issue, one worktree, one PR. The stations are user-invoked, in order:
`/start-work <n>`, `/implement <n> in <worktree path>`, `/make-pr`,
`/resolve-review-suggestions <pr>`, then `/finish-work <n>` from the main
checkout, never from inside the worktree it removes. The PR stays a draft until
`finish-work` marks it ready, which starts the `verify` check on GitHub.
`finish-work` is `node scripts/worktree.mjs finish <n>`, which also runs from a
plain terminal. Mechanics are `scripts/worktree.mjs`, configured by `worktree.config.json`;
`npm run verify` runs the steps that file lists.

**Every station ends with the rung block** (`docs/agents/rungs.md`): each
station runs in its own terminal and the user never returns to a finished one.
The block is printed by code, never composed: run
`node scripts/worktree.mjs rungs <issue>` and paste its stdout verbatim as the
last thing in the final message. A `Stop` hook refuses a station turn without
it. `/implement` is vendored and cannot carry this itself, so this rule covers
it, including after its code-review fixes.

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
  re-running the template's install.

## This repo is the template

- `chain/` is the **source** of the work chain: engine, station skills,
  `vendor/skills` (Matt Pocock's pinned set), `docs-agents/` and `templates/`
  starters. `factory/src/chain-manifest.mjs` is the one list of what ships and where it
  lands.
- `scripts/`, `.claude/skills/`, `.claude/settings.json` and `docs/agents/`
  are a **generated, committed copy** (`npm run chain:sync`). Never edit them
  by hand: `npm run chain:check` (CI) fails on drift. This repo cannot pin
  itself, so it consumes its own chain this way; every other repo gets it
  through `node factory/bin/install.ts <target>` and `factory.lock.json`.
- Upgrade the vendored set with `npm run skills:pull -- <tag>`, then
  `npm run chain:sync`.
- CI exposes the check names `finish-work` waits for: job `verify` (ci.yml)
  and job `conventions` (conventions.yml). `factory/test/chain.test.ts` fails
  if either is renamed or if the branch rule drifts from the stations'.
