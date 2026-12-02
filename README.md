# adu-factory

The portable spine of the Adu Dev software factory. It decides **how work runs**: which tickets may start, what a job is allowed to do next, whether a branch passes the gate. It never uses an LLM. Agents (Phase 2) supply judgment; this supplies state and verdict rules.

Design: `docs/factory/DESIGN.md` in `Herman-Adu/adu-dev`. This repo is the template; `factory-fixture` (formerly `factory-sandbox`) is where Phase 1 proves it.

## Layout

```
factory/
  src/        schemas (Zod, versioned), stage machine, store, frontier, intake, gate, router, stubs
  bin/        job, gate, worktree, check-conventions, install   (run with `node factory/bin/<name>.ts`)
  test/       node:test, no framework
  config.json checks.json worktree.json     per-project; install never overwrites them
chain/
  worktree.mjs  worktree/   the generic work-chain engine (worktree lifecycle, port, gate, rungs, sweep)
  rungs-stop-hook.mjs       Stop hook that refuses a station turn without the rung block
  test-kit.mjs              maps the engine's vitest-style tests onto node:test
```

`chain/` is the work chain the template owns (Herman-Adu/adu-dev#86). It is the engine moved from `scripts/` in `adu-dev` with its code unchanged (only the tests' import line now points at `test-kit.mjs`), plain `.mjs` with no build step and not covered by `tsc --noEmit`. It is deliberately separate from `factory/src/worktree.ts`: that is the executor's own worktree code, a different job, and the "bin/worktree drift" trigger in DESIGN.md still applies to the pair.

TypeScript runs directly under Node type stripping; `tsc --noEmit` is one of the factory's own checks. Zod is the only runtime dependency.

## Commands

```
npm run typecheck
npm test
node factory/bin/job.ts init <issue> <surface>
node factory/bin/job.ts advance <issue> <stage>
node factory/bin/job.ts resume <issue>
node factory/bin/install.ts <target-repo>
```

`FACTORY_CRASH_AFTER=<stage>` kills `bin/job` the moment a job is persisted in that stage. It exists to prove resume-from-files.

## Rules the code enforces

- Only `store.ts` writes `job.json`, by write-then-rename.
- No review without a passing gate for the current round; no approve without an explicit APPROVE from every routed reviewer; no merge without the approver's APPROVE and autoMerge, and no `merged` until the host confirms it; no jump from `queued` to `build`.
- A blocker counts as merged only when a PR merged into the base branch has a head branch of `<type>/<blocker>-<slug>`. A closed blocker with no such PR is reported, not guessed.
- The gate reads `checks.json` from the main checkout and fails any branch touching `protected_paths`.
- Auto-merge is off: the approver escalates, a human merges, `bin/job reconcile` closes the issue.
