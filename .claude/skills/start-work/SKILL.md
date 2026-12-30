---
name: start-work
description: "Open an isolated worktree for a GitHub issue and hand off to /implement. Station 1 of the work chain."
argument-hint: "<issue-number | issue-url | branch-name>"
disable-model-invocation: true
---

# Start Work

Station 1 of the chain: `start-work` -> `/implement` -> `make-pr` ->
`resolve-review-suggestions` -> `finish-work`. This one sets up an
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

If the branch already has a worktree (`git worktree list`), reuse it: run steps 2, 3 and 4 (all
safe to repeat), then report in step 5.

## 2. Read and claim the ticket

`<n>` is the issue number in the branch name. Read the body and every comment
(facts about a ticket live in its comments):

```bash
gh api "repos/{owner}/{repo}/issues/<n>"
gh api --paginate "repos/{owner}/{repo}/issues/<n>/comments"
node scripts/worktree.mjs claim <n>
```

`claim` assigns the ticket to your real login, so `worktree.mjs next` stops
offering it. Exit `3`: it is closed, a pull request or someone else's; say which and stop.

**Labelled `no-diff`?** Its result goes on the issue, so once claimed skip steps 3 and 4 and
report in step 5 with `Worktree: none (no-diff)` and no branch, base or servers. The block
then has its own rungs and says how to close the ticket (`docs/agents/rungs.md`). If the
ticket has a worktree all the same, start nothing in it and report its path: the block names it too.

## 3. Create the worktree

```bash
node scripts/worktree.mjs create <branch>
```

Cuts from `origin/<base>` (`base` in `worktree.config.json`, `main` by default; never the local
branch), places the tree at
`<repo-parent>/worktrees/<type>-<n>-<slug>`, refuses to nest, copies
the config's `copy` files if present and runs its `postSetup` commands (for example
`npm ci` or `pnpm install --frozen-lockfile`). The last stdout line is the
absolute path. Do not `cd` there: a `cd` does not persist between tool calls,
so every later station addresses the worktree by absolute path.

For a branch that already has a worktree, `create` makes that one ready again: it stops its dev server
if `dev start` started it (step 4 says whether to start it again; an environment is left up), keeps every `copy` file
that is there and names it, copies one that is missing, and runs `postSetup` again. When the
folder is gone, it makes the worktree again from its branch. The copies are all made anew only then, and
when the first `create` ended before they were done. The branch and its commits stay as they are. When
it refuses, its message says what to do.

## 4. Servers: only what the ticket needs

Decide from what the ticket changes. When it changes several of these, take every `yes`:

| The ticket changes | Dev servers | Environment |
|---|---|---|
| Scripts, guards, docs, CI, the chain | no | no |
| App code, styles, content, schemas, shared packages, app dependencies | yes | no |
| How the containers are built or run, or the app must run in two worktrees at once | as needed | yes |

- Unclear from the ticket: dev servers yes, environment no.
- `appPaths` and `environment.paths` in `worktree.config.json` say which files are the app and what its environment is built
  from. A ticket that changes files under `environment.paths` needs the environment, whatever they are.
- With no `appPaths` the table still decides, but `implement` will ask for a server whatever changed. Say so in the report,
  and that setting it avoids that.
- Only an `environment` in the config: it stands in for the dev servers. Only dev servers: there is no environment to start.

The ticket is only a prediction: before `implement` is ticked, the real diff is checked (`docs/agents/rungs.md`).
Run the line for each one needed, the environment first:

```bash
node scripts/worktree.mjs env start "<absolute worktree path>"   # "environment"
node scripts/worktree.mjs dev start "<absolute worktree path>"   # "devServer" or "devServers"
```

Report what you skipped and why, with its command, for example `Servers: none (scripts only); to start: node
scripts/worktree.mjs dev start "<path>"`. With none in the config, report `Servers: none (none configured)`.
Quote the path; Windows paths contain spaces. `env start` can take minutes: run it in the
background and wait for its exit. Both gate on health, not on an open port. Exit `0` up, with
the URLs on stdout; `3` a port or address is taken, and the message names the holder (say so;
offer to stop it, or what the message suggests); `1` failed or unhealthy (for `dev`, see
`<worktree>/.dev-server.log`). A non-zero exit does not fail the station: the
worktree is the artifact.

## 5. Report, then stop

```
Branch:   <branch>
Base:     origin/<base>
Worktree: <absolute path>
Issue:    #<n> <title>
Servers:  <verdict and URLs; what was skipped, why, and the command that starts it>
```

Then run `node scripts/worktree.mjs rungs <n>` and paste its stdout verbatim as
the last thing in the message (`docs/agents/rungs.md`). Never compose the block by hand.

Do not implement, and do not push: `make-pr` pushes. Never delete or reset an
existing worktree: teardown belongs to `finish-work`.
