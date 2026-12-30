# adu-factory

The portable spine of the Adu Dev software factory. It decides **how work runs**: which tickets may start, what a job is allowed to do next, whether a branch passes the gate. It never uses an LLM. Agents (Phase 2) supply judgment; this supplies state and verdict rules.

Design: `docs/factory/DESIGN.md` in `Herman-Adu/adu-dev`. This repo is the template; `factory-fixture` (formerly `factory-sandbox`) is where Phase 1 proves it.

## Layout

```
factory/
  src/        schemas (Zod, versioned), stage machine, store, frontier, intake, gate, router, stubs
  bin/        job, gate, agent, check-conventions, install, setup, doctor, dashboard, intake-suite   (run with `node factory/bin/<name>.ts`)
  dashboard/  the live, read-only job board: server (server-sent events), model, markdown, page.html
  test/       node:test, no framework
  config.json checks.json     per-project; install never overwrites them (config.json is schemaVersion 2)
chain/
  worktree.mjs  worktree/   the generic work-chain engine (worktree lifecycle, port, gate, checks, rungs, sweep)
  rungs-stop-hook.mjs       Stop hook that refuses a station turn without the rung block
  verify.mjs                the generic verify runner: runs the steps worktree.config.json lists
  skills/                   the four station skills (start-work, make-pr, resolve-review-suggestions, finish-work), repo-neutral
  test-kit.mjs              maps the engine's vitest-style tests onto node:test
  fake-gh.mjs               answers `gh` in-process for the tests that run the engine
  test-fixtures.mjs         for tests: a temp folder that is removed after them, free ports, and a line that ends a process with its test
  test-temp-check.mjs       fails a test run that leaves anything in the temp directory
  fake-bin.mjs              stand-ins for commands such as pnpm and yarn, for the same tests
  (the list of what ships lives in factory/src/chain-manifest.mjs: install copies factory/src, never chain/)
  sync.mjs                  generates this repo's own scripts/, .claude/ and docs/agents/ from chain/; --check fails on drift
  skills-vendor.mjs         check/pull for the vendored set
  vendor/skills/            Matt Pocock's skills at a pinned release (vendor.lock.json, licence)
  docs-agents/ templates/   starters (docs/agents/*, CLAUDE.md, AGENTS.md: upgraded until the project edits them) and worktree.config.json (settings: written only where absent)
scripts/ .claude/ docs/agents/   GENERATED from chain/ by `npm run chain:sync`; never edited by hand
worktree.config.json        this repo's chain config (schemaVersion 1)
```

### `worktree.config.json`

One file per repo, read by `chain/worktree.mjs` and `chain/verify.mjs` and by the factory, through `chain/worktree/config.mjs` (plain JS, no dependencies, so it can be copied into repos without zod). Unknown versions, unknown keys and malformed fields are refused with the field named. The gate protects this file and the engine in every repo, as it does `factory/**`: a job that changes them fails.

```json
{
  "schemaVersion": 1,
  "base": "main",
  "copy": [".env.local"],
  "postSetup": [["npm", "ci", "--prefer-offline"]],
  "devServer": { "command": ["npm", "run", "dev"], "port": 3000, "health": "/", "expect": 200 },
  "verify": { "steps": ["typecheck", "test"], "env": {} }
}
```

`base`, `copy`, `postSetup`, `devServer`, `devServers`, `environment`, `appPaths`, `review`, `requiredChecks`, `checksTimeoutMinutes`, `mergeMethodCommand` and `verify.env` are optional; `schemaVersion` and `verify.steps` are required. A step is a `package.json` script, run in order with the repo's package manager (`npm run <step>` in an npm repo); the first failure stops the run and is named. `copy` names files that git ignores, such as `.env.local`, to take from the main checkout into a worktree; `postSetup` is the commands that then make it ready. When `start-work` reuses a worktree, `create` first stops the dev server that `dev start` started there (an `environment` stays up), keeps a `copy` file that is there (unless the first `create` ended before its copies were done, or the folder was gone and is made again), and runs `postSetup` again: that is where to clear build output that goes stale. The factory passes `create --no-setup`: git writes the branch's files with its hooks off, and nothing is copied or run, because a job's code runs in a sandbox and not on this machine (`docs/build-agent.md`). `remove` then runs no `environment` command in that worktree either. A repo with no server simply has no dev-server stations. `review` says who reviews before the merge: `copilot` (the default) or `local`, the `/code-review` that `make-pr` runs, which `finish` needs on record for the head it merges. This repo's own values are in its `worktree.config.json`.

**Required checks.** Before a merge, `finish` and the factory's `job merge` wait for the same checks, read by the same code (`chain/worktree/checks.mjs`):

```json
"requiredChecks": ["Verify", "Build / web"],
"checksTimeoutMinutes": 45
```

- `requiredChecks` names the checks that must end in `success`, spelled as GitHub shows them: a job's `name:`, or its id. Give a name to one workflow only: GitHub asks for unique job names too, because results under a shared name cannot be told apart. The default is `["verify", "conventions"]`.
- Every other check GitHub requires on `base`, by a ruleset or by classic branch protection, must finish without failing. `skipped` and `neutral` pass there, as they do on GitHub, but only from a run that the ready PR started, never a draft's. So a workflow with such a check has to run on `ready_for_review`. A push and the ready transition can come in together, and then a single skipped run could be either's: within two minutes of the head's first runs, only a second run of the check settles it, and without one the wait goes on and refuses at its limit. Runs of another event, such as `push`, do not show it.
- With nothing named (`[]`) and nothing required, the merge is refused.
- `checksTimeoutMinutes` limits the wait. Left out, it is 20 minutes in `finish` and 10 in `job merge`.

The doctor compares the names with what GitHub requires, and warns when admins may merge past it (a failure when `autoMerge` is on). Reading who may bypass needs admin rights on the repo; what cannot be read is a warning too, and a failure with `autoMerge` on.

**Merge or squash, for each PR.** `finish` squashes. A repo that takes a template's updates by git merge needs those PRs to land as merge commits, because the next update looks for the last merged version and a squash loses it. Such a repo names a command that decides:

```json
"mergeMethodCommand": ["node", "scripts/merge-method.mjs"]
```

- It runs in the main checkout, just before the merge, with two more arguments: the full sha of the PR's head, then that of `base` as it is on GitHub now. Both commits are there to read with git. It runs from the main checkout so that a branch cannot change how it is merged itself.
- It prints `merge` or `squash`, and nothing else on stdout. A package manager's own lines count as output: use `pnpm --silent` or call the script with `node`.
- Any other output, a failure, or more than 2 minutes stops before the merge and shows the message. It never falls back to a squash. A main checkout that does not have the setting yet, while `base` on GitHub has it, stops too. Pull after a change to the script itself: that is not noticed.
- On Windows the parts of a command are joined with spaces and not quoted, here as in every command of this file, so keep spaces out of the script's path.
- The factory's `job merge` asks the same command (`node scripts/worktree.mjs merge-method <head-sha>`), and its answer goes before `mergeMethod` in `factory/config.json`. Without the setting, `finish` squashes and `job merge` uses `mergeMethod`. A person who merges on GitHub, as with `autoMerge` off, chooses there: run that same command to see which to pick.
- The doctor fails unless the repo's settings and the rulesets on `base` allow both merge commits and squash merges, and warns when it cannot read them. It does not read "Require linear history" in classic branch protection, which refuses merge commits too: turn that off yourself.

**The check that runs the tests.** `autoMerge: true` in `factory/config.json` works only when a check in `factory/checks.json` is marked as the tests:

```json
{ "name": "test", "command": "npm test", "timeoutSeconds": 300, "runsTests": true }
```

- The mark is a person's statement that this check runs real tests. Nothing can prove that the tests are good, so read what the check runs before you mark it. Install proposes the mark in a repo that has a `test` script, for you to confirm.
- Without a marked check a job still runs to a ready PR, and a person merges it: `job merge` refuses before anything is moved, the queue lists the job as `wait` with the reason, and the doctor fails. A `checks.json` without the mark is valid.
- In a repo with no tests, leave `autoMerge` off and make the first ticket a test setup. When its PR is merged, mark that check, then turn `autoMerge` on.

**Several servers.** `devServers` replaces `devServer` in a repo where one command starts more than one:

```json
"devServers": {
  "command": ["pnpm", "dev", "--web-port", "{port:web}", "--api-port", "{port:api}"],
  "services": [
    { "name": "web", "port": 3000 },
    { "name": "api", "port": 1337, "health": "/_health", "expect": 204 }
  ]
}
```

`dev start` waits until every service answers `health` with `expect` (`/` and 200 when left out) and names the one that does not. When the command has ended and another app answers on its port, that is a refusal (exit 3), not a server that is up. So the command has to stay for as long as its server runs: one that starts it in the background and ends is refused too, unless the server can still be tied to the worktree. `dev stop`, `finish` and job cleanup stop them all. `{port:<name>}` in the command is where that service's port goes, and `{port}` is enough when there is one service. Services with a placeholder get their own ports in each worktree: the configured ones, else the first free set 10, 20 and so on higher. One without a placeholder keeps its configured port, so one worktree at a time can run it, and a clash is refused with the service, the port and who holds it. A single `devServer` works as before and takes `{port}` too; without it, `dev start --port` still adds `-p <port>`.

The factory starts the same servers, or the environment below where it is needed, for a UI review, so that `reviewer-ui` and `reviewer-ux` look at the page (`docs/reviewers.md`, "The running page"). Put `{port}` in the command, or only one job at a time can have that review.

**App environment.** `environment` is for a repo that runs each worktree's app as its own stack, usually containers. The engine runs the repo's commands in the worktree and manages nothing itself; the repo allocates the ports.

```json
"environment": {
  "start": ["pnpm", "preview:up"],
  "stop": ["pnpm", "preview:down"],
  "status": ["pnpm", "--silent", "preview:status", "--json"]
}
```

`status` prints one JSON object for the worktree it runs in, and nothing else on stdout:

```json
{ "up": true, "services": [{ "name": "web", "url": "http://web.feat-1-x.localhost:4300", "health": "healthy" }] }
```

`health` is `healthy`, `starting`, `unhealthy` or `none` (running, with no check); `url` is null or left out for a service with no address; other keys are ignored. A stack that is not up is `{ "up": false, "services": [] }`. Output of any other shape is an error that shows it. The JSON counts, not the exit code.

- `node scripts/worktree.mjs env start <worktree>` starts it, waits while a service is `starting` (5 minutes at most) and prints each address. When another worktree's environment is up at the same address, it stops the one it just started (one that was up already stays up) and refuses (exit 3), naming the service and that worktree. A clash can also make the repo's own `start` fail first, on a fixed container port: that is exit 1, with the command's output and what is up in the other worktrees. `env status` prints the JSON, `env stop` stops it.
- Removing a worktree, by `finish` or by job cleanup, runs `stop` first. When the engine started the environment and `stop` fails, the worktree is kept and the command can be re-run. When it did not, it warns with the stop command and goes on: the command may fail only because the container engine is off.
- `start` may take 20 minutes, `stop` 10 and `status` 1. A command that runs over is killed and counts as failed.

**Which servers a ticket needs.** Say which files are the app, and which ones its environment is built from or run by:

```json
"appPaths": ["apps/**", "packages/**", "pnpm-lock.yaml"],
"environment": { "start": ["..."], "stop": ["..."], "status": ["..."], "paths": ["docker/**", "compose.yaml"] }
```

- `start-work` decides from the ticket: nothing for scripts, docs or CI, the dev servers for the app, the environment only for a change to the containers or an app that must run in two worktrees at once. A repo with only an `environment` uses that for its app.
- Before `implement` is ticked, the branch's real diff is checked against these paths (`docs/agents/rungs.md`, "The app has been up"). With no `appPaths` every file counts as the app, so a ticket that changes only scripts needs a server too; the doctor warns.
- A factory page review starts the dev servers, and the environment only when the branch changes a file under `environment.paths` or the repo has no dev servers. Where the dev servers cannot run without the environment, list the patterns of `appPaths` in its `paths` too: a change to the app then needs both, and one to scripts still neither. The environment is then to be started again after each such commit, as in a repo that has nothing else.
- `start` has to build in what changed (`docker compose up --build`, for example): the chain takes a start that ends well as one that has the commit in it.
- The patterns are those of `protectedPaths`: from the repo's root, `dir/**` is everything under `dir`, and `*` stays within one folder. A pattern spelled as git never spells a name, such as `/apps/**`, `apps/` or `../apps/**`, is refused. The doctor names one whose folder is not there, and one like `apps`, which matches nothing inside that folder.

**Package manager.** `chain/worktree/package-manager.mjs` is the one place that reads it: `packageManager` in `package.json`, else the lockfile, else npm. Another manager's lockfile beside npm's leaves the repo npm, and the doctor warns; both a pnpm and a yarn lockfile, or a `packageManager` other than npm, pnpm or yarn, are refused with what to set. The verify runner, the builder's allowed commands, the doctor and the starters install writes all follow it, and so does the install `finish` runs in the main checkout when its pull changed the lockfile (a failed one is a warning; the next `finish` installs again, and with pnpm or yarn first deletes the `node_modules` of the root and its packages, but not of another project in the repo). `postSetup` and the server and environment commands are run as written, so name your own there. Only npm needs a `--` before flags meant for the script (`npm run dev -- -p 3001`, but `pnpm run dev -p 3001`): pnpm and Yarn 2 or later hand that `--` to the script too. `dev start --port` adds its own arguments the right way for each. Shared build output and caches need no setting of their own: `postSetup` also runs when a worktree is reused, so a script there can link or clear them.

`verify.env` is applied to every step, and the steps come from the tree being verified, so a branch can change both: that is the same trust a branch already has over its own `package.json` scripts.

The skills and the runner name their files as they sit in an installed repo (`scripts/worktree.mjs`, `scripts/verify.mjs`, `scripts/worktree/gate.mjs`); in this source directory the same files are under `chain/`. `factory/src/chain-manifest.mjs` owns that mapping. This repo runs the chain from its generated `scripts/` and `.claude/`, so `start-work` through `finish-work` work from its own root; CI (`npm run chain:check`, `npm run skills:check`) fails when that copy drifts from `chain/`.

### Intake rules (no model)

`factory/src/intake-result.ts` is the deterministic half of the intake agent. `intakeResultSchema(config)` is the agent's output (`verdict` PROCEED/NEEDS-INFO/REJECT, `risk`, `surfaces` (one or more), up to 5 `questions` of at most 300 characters, `reason`, `injection_suspected`; strict), and the `--json-schema` argument is `intakeJsonSchema(config)`, generated from it with `z.toJSONSchema`. NEEDS-INFO needs a question; PROCEED and REJECT take none.

`node factory/bin/job.ts intake-run <issue>` is the whole path in one command: it checks `claude` is present and new enough, launches the intake agent read-only (the flags in `docs/intake-suite.md`, never `--bare`), records the spine's verdict with `total_cost_usd` as the verdict's `costUsd`, moves the job (PROCEED to `build`, NEEDS-INFO to `needs-info`, REJECT to `rejected`) and posts the questions or reason. A run that is not accepted (below) is refused: nothing is recorded and the job stays in `intake`. A rejected job stays rejected until a human runs `reopen`. Unattended runs need `claude setup-token` done first; without it the run is refused as an unreadable result. An unattended `/factory run` also needs its folder trusted ("Steps in each installed repo", step 4). A non-zero `claude` exit is refused too. `intake-record` below is the same acceptance and recording, given a saved result file instead of a launch.`node factory/bin/job.ts intake-record <issue> <run.json>` takes the agent's raw `claude -p` result. It is accepted only if `subtype` is `success`, `is_error` is false and `structured_output` parses (a run that hit `--max-turns` or `--max-budget-usd` records nothing: both caps enforce and return `is_error: true`, see `docs/probes/caps.md`). Then the spine decides, in this order: injection suspected forces REJECT; a surface the agent read and the job is not marked with (by the ticket's `surface:*` labels, or by a diff in an earlier round) turns only a PROCEED into NEEDS-INFO, and the comment names both sides (a label the agent did not read stops nothing: it adds its reviewers); otherwise the agent's verdict stands. Risk is the higher of the agent's risk and the highest `riskFloor` among the surfaces the job is marked with. The recorded verdict is the spine's, so the `intake>needs-info` and `intake>rejected` guards pass on it; every attempt's raw result is kept (`factory/jobs/issue-<n>/intake-raw.json`, then `intake-raw-2.json`, and so on, never overwritten) so an override can be audited. `writeAgentInput` writes the agent's input to `factory/jobs/issue-<n>/intake-input.json` (the prompt carries only that path): labelled sections for the issue body, the comments and the parent issue's body (fetched by the caller), with no `surface:*` label, so the agent's surfaces are an independent read. Comments are kept only when `author_association` is OWNER, MEMBER or COLLABORATOR and the user is not a bot (adu-dev `docs/factory/DESIGN.md`, "Intake input").

`install` keeps an existing project's `config.json`, so an existing project sets `queueLabel` itself (this repo uses `ready-for-factory`, apart from the work chain's `ready-for-agent`). `config.json` is **schemaVersion 2**: it adds `riskFloor` (surface to least risk; the template ships `security`, `schema` and `infra` high, `contract` medium; every key must be in `surfaces`). To migrate a project, set `"schemaVersion": 2` and add `riskFloor` (`{}` for none); `install` refuses a v1 config and says so before copying anything. The optional `surfacePaths` maps a surface to path patterns, so a job's diff can add reviewers its labels did not ask for (`docs/reviewers.md`); a config without it keeps working.

### Install

Look first, then install:

```
node factory/bin/install.ts <target> --dry-run
node factory/bin/install.ts <target> [--accept <file or skill folder>]... [--accept-check <check name>]...
```

**The dry run writes nothing.** It lists what would be added, replaced, removed and kept, names every replaced file that differs from the template, and prints the settings files it proposes. It exits 1 when the install would stop, and says why. An unknown argument is refused.

**One rule for every file the template owns** (`scripts/`, the shipped skills, `factory/src`, `factory/bin`, `factory/dashboard`, `factory/agents`), on a first install and on a re-install:

| The file in the target | What install does |
|---|---|
| is missing | adds it |
| holds a text that was once shipped: its hash is in the last lock, the text is in this repo's git history or, for a vendored skill, in the history of its upstream | replaces it |
| holds anything else | stops, writes nothing and names it, until you accept it by name: `--accept <file>`, or `--accept .claude/skills/<skill>` for a whole skill |

An edit worth keeping goes into this template first, or becomes a skill of its own under another name. The upstream is cloned to a temporary directory, and only when a vendored file is not otherwise known; when it cannot be reached, install says that such a file may only be an older version. It needs a full clone of this repo to know older versions of ours.

Install also stops, before it writes, when a kept `worktree.config.json`, `factory/config.json`, `factory/checks.json` or `.claude/settings.json` cannot be read by the new scripts, and when no job that runs on a pull request reports a name in `requiredChecks`. Pass `--accept-check <name>` on each install for a check that something else reports. A repo with no workflow of its own yet, `conventions.yml` aside, has nothing to compare, and the doctor says that its CI is missing.

It names, and leaves alone, what earlier stations leave behind (other files in `scripts/worktree/`, the factory's code folders and the shipped skills' folders, a slash command with a shipped skill's name, and the scripts an old station names) and each `package.json` script whose name the chain needs for something else, such as `verify`.

**Settings are proposed, for you to confirm.** Where absent, `worktree.config.json` and `factory/checks.json` are written, on a plain install too, with the repo's package manager and those of its scripts `typecheck` (or `type-check`, `check-types`), `lint`, `test` and `build` that exist. The surfaces in `factory/config.json` name no framework, except in a repo that depends on Strapi, which gets `strapi-schema` and `strapi-content` in place of `schema`. The dry run shows them first: to change one, save your own file before installing, or edit it before you commit. The doctor fails when a verify step or a check names a script that does not exist.

`node factory/bin/install.ts <target>` also ships the chain: the engine, the station skills, the vendored set with its lock, the Stop hook and the allow rules for the factory's commands (both merged into `.claude/settings.json`, beside the project's own; the doctor names a missing rule), and every chain file hashed under `chain` in `factory.lock.json` (the factory's code under `factory`), so a later install removes a file the template dropped (unless it was edited locally). `CLAUDE.md`, `AGENTS.md` and `docs/agents/*` are starters: the lock keeps the hash of the template text each was last in line with (`starters`), so a re-install upgrades one with no edits, leaves a deleted one deleted, removes an unedited one the template retired, and keeps an edited one. When the template's text for an edited one has changed since, or no install has its starting text on record, it warns that the file may be stale and prints a `git diff` command. The warning repeats on every install until the project edits the file, and returns, with the same starting point, if the template's text changes again before the file matches it. For a lock from before those hashes, the template's git history (a full clone) tells an old template text from an edit; a starter the project had deleted cannot be recognised there, so it is written once more. That history is not in the lock, so `node scripts/worktree.mjs reinstall` cannot verify a starter upgraded that way, and the PR gets a normal review. `worktree.config.json` is written only where absent. An addendum in `factory/addenda/` is never written, only hashed, in `addenda.lock.json` beside it (an older lock held those hashes; a re-install moves them there): it holds what the project adds to an agent's prompt, such as the changes it never wants merged without a person (`factory/agents/README.md`, "Project addenda"). Add `verify`, `skills:check` and `skills:pull` to the target's `package.json` scripts (the installer prints them).

#### Steps in each installed repo

The installer cannot do these, and the chain does not work without them. Land them together with the (re-)install.

1. **CI workflow.** The job reports under a name in `requiredChecks` (`verify` by default; require it on GitHub too), skips drafts, runs on `ready_for_review`, and runs the config's list instead of naming steps:

   ```yaml
   on:
     pull_request:
       types: [opened, synchronize, reopened, ready_for_review]
     push:
       branches: [main]

   jobs:
     verify:
       if: github.event_name != 'pull_request' || !github.event.pull_request.draft
       runs-on: ubuntu-latest
       steps:
         # checkout and setup-node, then:
         - run: npm ci
         - run: npm run verify
   ```

   In a pnpm repo these are `pnpm install --frozen-lockfile` and `pnpm run verify`; with Yarn 1 `yarn install --frozen-lockfile`, with later versions `yarn install --immutable`, then `yarn run verify`. The doctor accepts the usual other forms, such as `pnpm ci`, `yarn verify` and pnpm's setup actions when they install.

   Every step in `verify.steps` now runs on a GitHub Linux runner, including any that only ran on a developer's machine before (a boot check, say). Try the list there before relying on it.
2. **Branch ruleset (repo owner, on GitHub).** Turn on Copilot review of draft pull requests (`review_draft_pull_requests: true`). Without it a draft gets no review, and `finish-work` refuses an unreviewed head.
3. **Repo-owned docs.** A re-install upgrades `CLAUDE.md`, `AGENTS.md` and `docs/agents/*` only where the project has not edited them. For each one it warns "may be stale", run the `git diff` it prints and bring over what applies. Do it in the same PR.
4. **Trust the folder, on each machine that runs the factory unattended.** Start `claude` in the main checkout once and accept the trust dialog. The skill's own tool grant ends with its first turn, so later turns run on the rules install puts in `permissions.allow` of `.claude/settings.json` (#203), and Claude Code ignores a project's allow rules in a folder nobody has trusted ([permissions](https://code.claude.com/docs/en/permissions)). `claude -p` never asks: it warns on stderr, the run stops after its first step, and the exit code is still 0. Where nobody can accept the dialog, such as a throwaway CI checkout, pass the skill's `allowed-tools` list with `--allowedTools`. The rules hold for every session in the repo, so any of them may run `job.ts`, `merge` and `reject` included, without a prompt; to keep one that no run needs for a person, add an `ask` rule for it, such as `Bash(node factory/bin/job.ts reopen:*)`. The doctor names a missing rule, and an `ask` or `deny` rule in the project's `.claude/settings.json` or `settings.local.json` that stops a command `/factory run` needs. It does not read your own `~/.claude/settings.json` or managed settings, where such a rule wins too, nor whether the folder is trusted.
5. **Docker Sandboxes, on each machine that runs the factory, and `sandbox` in `factory/config.json`.** The builder, the gate's checks and the app of a page review run in one, and nothing runs without it. `docs/build-agent.md` ("The sandbox") has the settings and the template to make; the doctor says what is missing.

A re-install also retires `factory/worktree.json`, from when the factory had its own worktree engine. It is removed when it is the unedited starter (a warning names each setting that stops applying: that starter copied `.env.local` and `.env` into every worktree, so list them under `copy` in `worktree.config.json` if jobs need them) or says the same as `worktree.config.json`. Otherwise the install stops before it changes anything and names each difference. The engine files from then are removed too, under the rule above. A `worktree.config.json` with a key the engine does not know stops it too. The deletions are not in the lock, so `node scripts/worktree.mjs reinstall` cannot verify that one PR and it gets a normal review.

#### A repo that is itself a template

Install only in the template. The repos made from it, its clients, get the files through that template's own sync and never run install: two sources for one file cannot both be right. So the sync has to treat each file by its owner (#194):

| Owner | Files | On a sync |
|---|---|---|
| Template | `factory.lock.json` and each file it names under `chain` (in `scripts/` and `.claude/skills/`), `factory` (`factory/src`, `factory/bin`, `factory/dashboard`) and `agents` (`factory/agents`). Not the whole of `scripts/` or `.claude/skills/`: other files there are the repo's | replaced; `factory/agents` whole, and a file the lock no longer names is removed, as install does |
| Merged | `worktree.config.json`, `factory/config.json`, `factory/checks.json` | merged, so the client keeps its own settings |
| Client | `factory/addenda/`: the addenda and `addenda.lock.json`, the record of their hashes | left alone |

`factory/addenda/` belongs to whichever repo it is in, so the template's own addenda, and its record, are not synced either. #194 named no owner for the rest (`CLAUDE.md`, `AGENTS.md`, `docs/agents/`, `.claude/settings.json`, `.github/workflows/`), so the template decides; the doctor in the client says when the allow rules or the CI job it needs are missing. The sync is the template's: nothing here runs or checks it.

After the first sync, and after each later one, run this in the client:

```
node factory/bin/setup.ts
```

It copies no file. It pins the client's addenda, adds `factory/jobs/` to `.gitignore` where missing, creates the labels the repo lacks on GitHub (`gh` has to be signed in) and runs the doctor. It is safe to repeat, says what differed from the last pin, and exits 1 when the labels could not be set up or the doctor finds a `FAIL`. Install does the same setup after its copy, but its exit code is the doctor's alone. The steps above, "Steps in each installed repo", apply to a client too, but for the third: its docs come from its own template.

`chain/` is the work chain the template owns (Herman-Adu/adu-dev#86). It is the engine moved from `scripts/` in `adu-dev` (#35, code unchanged apart from the tests' import line pointing at `test-kit.mjs`; #36 then made it read `worktree.config.json` through one parser and added the verify runner and station skills), plain `.mjs` with no build step and not covered by `tsc --noEmit`. The factory runs on the same engine: it makes and removes job worktrees with `scripts/worktree.mjs` (`factory/src/engine.ts`) and imports the config parser and small helpers from `scripts/worktree/`, typed by the `.d.mts` file beside each. So there is one parser, one start and stop of servers and environments, and one worktree removal.

TypeScript runs directly under Node type stripping; `tsc --noEmit` is one of the factory's own checks. Zod is the only runtime dependency.

## Commands

```
npm run typecheck
npm test
node factory/bin/job.ts init <issue> <surface>[,<surface>...]
node factory/bin/job.ts advance <issue> <stage>
node factory/bin/job.ts resume <issue>
node factory/bin/job.ts reopen <issue> --reason "<text>" --by <name>
node factory/bin/install.ts <target-repo> [--dry-run]
node factory/bin/setup.ts                     # in a repo made from a template: labels, addenda, doctor
node factory/bin/dashboard.ts [--port 4317]   # live read-only board of factory/jobs; prints its URL
```

The dashboard watches `factory/jobs/*` and pushes every change to the open page (server-sent events, no polling). It reads jobs through the spine's schemas, never writes a job file and never calls `bin/job`; a file that fails its schema shows as a banner while the other jobs still render. Try it: `node factory/bin/job.ts init <n> <surface>`, start the dashboard, open the URL, then `job advance` from another terminal. Binds `127.0.0.1` only. A card's title comes from `issue.md` in the job folder when one exists, else `Issue #n`.

`FACTORY_CRASH_AFTER=<stage>` kills `bin/job` the moment a job is persisted in that stage. It exists to prove resume-from-files.

## Rules the code enforces

- `rejected` is terminal. `job.ts reopen` is the only way back (to `intake`), and it is for a human to run, never an agent (a convention: `--by` is free text). It needs `--reason` and `--by`, refuses any other stage, and keeps all history and verdicts (the next intake verdict supersedes the old one).
- Only `store.ts` writes `job.json`, by write-then-rename.
- No review without a passing gate for the current round; no approve without an explicit APPROVE from every routed reviewer; no merge without the approver's APPROVE and autoMerge with a check marked as the tests, and no `merged` until the host confirms it; no jump from `queued` to `build`.
- A blocker counts as merged only when a PR merged into the base branch has a head branch of `<type>/<blocker>-<slug>`. A closed blocker with no such PR is reported, not guessed.
- The gate reads `checks.json` from the main checkout and fails any branch touching `protected_paths`.
- Only `job merge` merges, and only with the approver's APPROVE, `autoMerge` on and a check marked as the tests (`runsTests`). Otherwise an APPROVE leaves the PR ready and the job waits in `approve`: a human merges, `bin/job reconcile` closes the issue (`docs/approver.md`).
