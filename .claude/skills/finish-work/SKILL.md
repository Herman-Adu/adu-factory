---
name: finish-work
description: "Land an open PR: mark it ready, wait for the checks and the review gate, merge (squash, unless the repo chooses per PR), tear down the worktree and local branch, sync main. Station 5, the mirror of start-work."
argument-hint: "<issue-number>"
disable-model-invocation: true
---

# Finish Work

Station 5. Merges to `main` and removes the worktree, so it is user-invoked. The
whole station is one command, which the owner can also run in a terminal with no
agent. Run it from the **main checkout, on `main`**:

```bash
node scripts/worktree.mjs finish <issue>
```

It owns every rule: where it may run, which PR it lands, the checks, the review
gate, the merge pinned to the cleared SHA (a squash, unless the repo's
`mergeMethodCommand` answers `merge`), teardown, the sync and, when
that changed the lockfile or an earlier install did not finish, an install in the
main checkout. It
prints one line per step, waits quietly, and prints the rung block last. Its
deadlines are its own; do not poll, retry or work around it, and never merge,
force or delete anything it refused.

The command is long-running: run it in the background (the Monitor tool, or
`run_in_background`) and wait for its exit.

## Exit

- `0`: merged and torn down. Report the `ok` and `warn` lines, then what the command
  printed about what is next, verbatim: from the first `next:` line down to the
  rung block. Do not pick a ticket yourself.
- `3`: it refused. Say why in plain words, then give the `next:` line it printed.
  Do not act on it: resolving threads, re-requesting Copilot, `git branch -D`
  and merging without a review are the owner's decisions. Never record a review
  (`reviewed <sha>`) from here to get past a refusal.
- `1`: it could not read or run something. Quote the message.
- `2`: usage error (no issue number). Nothing ran and no rung block is printed; run `node scripts/worktree.mjs rungs <issue>` for it.

Last, close with the rung block as `docs/agents/rungs.md` says. On exit `0`, `1` and `3` the command
already printed it as the last thing on stdout, even when it refused: paste that
block verbatim as the last thing in the message.
