---
name: verify
description: "Run the repo's verify steps (from worktree.config.json) in a worktree and report the first failure. Station 5 of the work chain."
argument-hint: "<absolute worktree path>"
---

# Verify

Station 5. CI proves the PR compiles; this proves the repo's own gate passes on
the pushed head. The steps are the repo's: `verify.steps` in `worktree.config.json`
lists npm script names, run in order, and the repo decides what they cover
(typecheck, tests, a build, a boot check, anything it needs).

If the repo has a dev server and a build step shares its output directory, stop
the server first and start it again after. Without a `devServer` in the config,
skip both:

```bash
node scripts/worktree.mjs dev stop "<worktree path>"
cd "<worktree path>" && npm run verify
node scripts/worktree.mjs dev start "<worktree path>"
```

(One `cd` inside the one command is fine; it does not persist.) With no path,
ask for it; the current directory may be the main checkout.

`npm run verify` runs the chain's verify runner (`scripts/verify.mjs` in an installed repo): the configured steps in order, with
`verify.env` applied to every one, naming the failing step and stopping there. It
reads the steps from the tree being verified, so a branch that changes them is
verified by the new list.

## Report

```
verify: pass | fail
failed step: <the step name from verify.steps>
output: <the failing lines, quoted>
```

After the report, run `node scripts/worktree.mjs rungs <n>` (the issue number)
and paste its stdout verbatim as the last thing in the message
(`docs/agents/rungs.md`). `npm run verify` records the pass marker only on a
complete pass, so a fail leaves `verify` unticked with no extra work; name the
failing step in the report.

Report the failing step and quote its output. Never claim a pass on a partial
run, and never skip a step to get green. Fix and re-run; if the fix is outside
the ticket, say so instead of widening the diff.
