---
name: start-work
description: "Open an isolated worktree for a GitHub issue and hand off to /implement. Station 1 of the work chain."
argument-hint: "<issue-number | issue-url | branch-name>"
disable-model-invocation: true
---

# Start Work

Station 1 of the chain: `start-work` -> `/implement` -> `make-pr` ->
`resolve-review-suggestions` -> `verify` -> `finish-work`. This one sets up an
isolated worktree so the main checkout stays untouched. The ticket is the plan;
this skill writes none. Mechanics live in `scripts/worktree.mjs` and
`worktree.config.json`, not in this file.

**Be automated.** Resolve by shape; ask only when genuinely ambiguous.

## 1. Branch name

| Argument | Action |
|---|---|
| digits, `#35`, or `.../issues/35` | `node scripts/worktree.mjs name <n>` prints `<type>/<n>-<slug>` |
| anything else | use verbatim; `create` validates it against `<type>/<issue>-<slug>` |

Never invent a branch name or an issue number. With no argument, ask.

If the branch already has a worktree (`git worktree list`), reuse it: run step 3 (it
is idempotent), then report in step 4.

## 2. Create the worktree

```bash
node scripts/worktree.mjs create <branch>
```

Cuts from `origin/<base>` (`base` in `worktree.config.json`, `main` by default; never the local
branch), places the tree at
`<repo-parent>/worktrees/<type>-<n>-<slug>`, refuses to nest, copies
the config's `copy` files if present and runs its `postSetup` commands (for example
`npm ci`). The last stdout line is the
absolute path. Do not `cd` there: a `cd` does not persist between tool calls,
so every later station addresses the worktree by absolute path.

## 3. Dev server (a step, not a favour)

```bash
node scripts/worktree.mjs dev start "<absolute worktree path>"
```

Only when `worktree.config.json` has a `devServer`; without one, skip this step and
report `Servers: none (no devServer configured)`. Quote the path; Windows paths
contain spaces. Gates on the configured health route answering the configured
status, not on an open port. Exit `0` up; `3` another process owns the dev port
(say so; offer to stop it, or re-run with `--port <N>`); `1` started but unhealthy
(see `<worktree>/.dev-server.log`). A non-zero exit does not fail the station: the
worktree is the artifact.

## 4. Report, then stop

```
Branch:   <branch>
Base:     origin/<base>
Worktree: <absolute path>
Issue:    #<n> <title>
Servers:  <dev verdict>
```

Then run `node scripts/worktree.mjs rungs <n>` and paste its stdout verbatim as
the last thing in the message (`docs/agents/rungs.md`). Never compose the block by hand.

Do not implement, and do not push: `make-pr` pushes. Never delete or reset an
existing worktree: teardown belongs to `finish-work`.
