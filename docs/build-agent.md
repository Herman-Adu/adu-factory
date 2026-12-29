# The builder agent

The builder turns a job in `build` into a draft PR. The agent is `factory/agents/builder.agent.md`
(role `builder`, tier `strong`, not read-only). Run it on a job with:

```
node factory/bin/job.ts build-run <issue>
```

The spine makes the worktree through the chain's engine, `scripts/worktree.mjs` (`name`, then `create --no-setup`), launches the
builder in a sandbox with the branch in it, brings its commits back, checks them, pushes the branch and opens the draft PR,
reads the report, and records the outcome. The ticket reaches the builder as a file
(a copy of `intake-input.json`, written by the intake run), never in the prompt, and the agent treats it as data.

## The sandbox

No command of the branch runs on the machine that holds your logins. The builder, the gate's checks and the app of a page review
each run in a [Docker Sandbox](https://docs.docker.com/ai/sandboxes/) of their own (`sbx`, a microVM), made for that one run and
removed after it. `src/sandbox.ts` is the only file that runs `sbx`; `src/code-box.ts` moves the branch in and out.

- **No host path is in it.** It is made without a folder, so nothing is mounted, and the spine checks that before anything goes in. `sbx`'s
  clone mode is not used: it mounts the whole main checkout for reading, ignored files, `.env` and `factory/jobs/` included.
- **What goes in:** the branch and `origin/<base>`, as a git bundle of what is committed; the files `sandbox.envFiles` names; then the repo's
  `postSetup` is run there, from the main checkout's `worktree.config.json`. The branch is a plain clone there, not a linked worktree, so a setup command
  that looks for the main checkout has to do without one. `copy` files do not go in. The builder also gets copies of
  the ticket, its last report and PR text, the last gate report and reviews, and what a person wrote.
- **What comes out:** for the builder, commits on its one branch, `build.md` and `pr-body.md`. git checks every object, the branch must
  still hold the commit that went in (no rewritten history), and the worktree is only moved forward, with hooks off. For the gate, each
  check's exit code and output. For the app, one published port on this machine's own address for each port its services have.
- **No GitHub login is in it.** The host pushes the branch, only that one and never forced, and opens or updates the PR. A branch that
  changes a protected path is not pushed at all, because a push would run a workflow it changed: the job goes to `needs-human`.
- **The network is a list.** The package registry of the repo's package manager, plus `sandbox.allowHosts`. The builder also reaches
  `api.anthropic.com` and `platform.claude.com`; the checks and the app do not, and their sandbox is not signed in to Claude.
  What the agent's own kit opens beyond that is denied, and the result is read back before the branch goes in.
- **No sandbox, no run.** When this machine is not set up, or the sandbox is not as asked, `build-run` and `review-run` refuse
  with the command that puts it right, and `bin/gate` exits 3: nothing is recorded. `job merge` pushes and merges nothing and hands the job to a
  person (`needs-human`) with the same reason. Nothing falls back to the host.

The reviewers, intake and the approver stay on the host: they have no Bash, and read files only. git runs in the job's worktree here too, always with
hooks, filters and diff and merge programs off (`src/worktree-git.ts`): a repo can keep those in the tree, and even `git status` can set one off.
On Windows a program is never looked for in the current folder, where the branch could have put a `git.exe`.

### In `factory/config.json`

```json
"sandbox": { "template": "adu-factory-node26:v1", "allowHosts": [], "envFiles": [], "memory": "4g" }
```

| Key | What it is |
| --- | --- |
| `template` | the saved Docker Sandboxes template, with the repo's Node in it. Required |
| `allowHosts` | more hosts, as `host:port`; `*.` or `**.` in front takes subdomains. A bare wildcard, or one for a top-level domain, is refused |
| `envFiles` | files git ignores, such as a test `.env`, to copy from the main checkout. The branch's code can read them, so never a real secret |
| `memory` | for each sandbox, `4g` when left out. The gate of a pnpm monorepo with a frontend and a CMS used 5.7 GB, so it needs `8g`, and `concurrency` 1 on a machine without that much to spare twice |

A config without `sandbox` still loads, and nothing that runs the branch's code starts. An install does not overwrite an existing config, so add
it by hand after an upgrade; `doctor` fails until it is there.

### Set up the machine, once

1. Install Docker Sandboxes and run `sbx login`. Sign in to Claude before step 2, which closes the browser to it: `sbx run claude` in an empty
   folder, `/login` there, then `sbx rm` that sandbox. A sandbox made after that is signed in by itself. With an API key it is `sbx secret set anthropic`.
2. Close what is open by default. These hold for every sandbox on the machine, your own too, so the factory never changes them: it names the command.

   ```bash
   sbx policy reset                                    # choose deny-all; in a script, follow it with `sbx policy init deny-all`
   sbx settings set ssh.agentForwardingEnabled false   # or code inside can use your SSH keys
   sbx settings set browser.enabled false              # or code inside can open addresses in your browser
   sbx daemon restart
   ```

   A host that the machine's own policy allows is open to every sandbox, whatever shorter list one has. Keep no other login in `sbx secret ls --global`. To undo it: `sbx policy reset` and choose balanced, `sbx settings unset <key>`.
3. Make the template: Docker's own Claude template with the Node of your `.nvmrc`, here 26.15.0. It is used by all three sandboxes.

   ```bash
   sbx create --name factory-template --skills off --static-mcp none claude
   sbx policy allow network --sandbox factory-template "nodejs.org:443,deb.debian.org:80"
   sbx exec -u root factory-template sh -c '
     until apt-get -o DPkg::Lock::Timeout=60 update; do sleep 2; done
     apt-get -o DPkg::Lock::Timeout=60 install -y libatomic1 xz-utils
     curl -fsSL https://nodejs.org/dist/v26.15.0/node-v26.15.0-linux-x64.tar.xz | tar -xJ -C /usr/local --strip-components=1'
   sbx stop factory-template
   sbx template save factory-template adu-factory-node26:v1
   sbx rm --force factory-template
   ```

   A repo on another package manager, or with a browser in its tests, puts that in its template as well: for pnpm, let the sandbox reach
   `registry.npmjs.org:443` too, and end the root command with `npm install -g pnpm@<the version in packageManager>`.
4. `node factory/bin/doctor.ts` says whether the machine is ready (`sandbox`).

## What the spine decides

The builder proposes; the spine disposes. `build.md` is the builder's claim, and the spine checks it
against what git and GitHub say before a job moves.

- `build.md` first line is `STATUS: READY` or `STATUS: BLOCKED`. A READY report needs a
  `## Summary` of three to five bullets.
- Build to gate (`refusal()` in `factory/src/stages.ts`, rules in `factory/src/build.ts`) needs all of:
  the builder's READY recorded for this round, `build.md` says READY, the remote branch equals the
  worktree HEAD, an open PR exists for the branch, it is a draft, its body closes the issue, and
  `git status --porcelain` is empty. A refusal lists every reason, not only the first.
- The spine publishes a READY, so it checks first: the commits could be taken, nothing was left uncommitted in the sandbox, no protected path
  is changed, and `pr-body.md` starts with a `TITLE:` line. When the PR text does not close the issue, that line is added.
- `STATUS: BLOCKED` moves the job to `needs-human`.
- The verdict is recorded on `job.json` as `PROCEED` (READY) or `ESCALATE` (BLOCKED), with `costUsd`
  and `raw` (the saved `build-raw.json`), so the schema did not change.
- A run that hit a cap, errored, or left no valid `build.md` records nothing and leaves the job in
  `build`. The commits it made and the files it wrote are kept, on this machine only. The previous `build.md` is renamed to `build.prev-<k>.md` before each run, so a report
  found afterwards is always from this run.
- A protected-path change is never pushed by a build, and fails the gate (`protectedViolations`). The builder is told the
  protected patterns by name in its prompt and ordered to stop as BLOCKED.
- `bin/gate` now also writes `round-<n>-gate.md`, and the pre-merge gate `round-<n>-gate-pre-merge.md`, because `job.gate` is cleared when a job returns to
  build. The prompt lists the last gate report, the builder's last report, and the reviews of the last round that had
  any, each from whatever round left it: a round that failed the pre-review gate has no reviews, so round 3 still gets round 1's.
  A run repeated in the same round gets its last report too. Any round's prompt lists what a person wrote with `job feedback`.
- No code of the branch can reach a record in the job folder, `job.json` included, so there is nothing to put back: a run that is killed
  partway leaves every record as it was (`factory/test/build.test.ts`). The guard that compared and restored them, `src/guard.ts`, is
  removed for that reason. One gate runs per job at a time (`gate.lock`, which `job merge` holds for the whole merge).
- `job advance <n> gate --worktree <path>` applies the same rule from the command line; without
  `--worktree` it is refused, because the spine looks at the world itself.

## Caps

Launched with `--max-turns 60` and `--max-budget-usd 1.5` (`BUILD_MAX_TURNS`, `BUILD_MAX_BUDGET_USD` in
`factory/src/build-launch.ts`). A cap hit ends the run with `error_max_turns` or
`error_max_budget_usd`, which `acceptBuildRun` rejects, as the intake probe in `docs/probes/caps.md`
shows.

**The rule: about twice the largest live run.** Measured on 2026-12-29 over the 29 builder runs in the fixture's job records
(`build-raw*.json`), the seven under "Live runs" below, which have no record there, and the first job in a pnpm monorepo (#200):

| Cap | Largest run | Next largest | Cap over largest |
| --- | --- | --- | --- |
| 60 turns | 30 (#31 round 2, $0.204, and the monorepo job) | 29 (#68 round 2) | 2.0 |
| $1.50 | $0.741 (the monorepo job, 30 turns) | $0.478 (#107 round 1, 20 turns) | 2.0 |

None of these runs hit a cap. In the fixture the two dearest runs are the first builds of the two tickets that change a page; the dearest of the others is $0.327 (#68 round 2).

**Before.** The caps were 80 turns and $6, a guess made with no run behind it. On 2026-12-15 the first seven runs set them to 60 turns and
$0.60, from a largest of 28 turns (#20 round 2) and $0.276 (#14). The budget cap became $1 with #250, when #107 had
brought $0.60 down to 1.3 times the largest run, and $1.50 with #200, when the monorepo job had brought $1 down to 1.35 times. That job's 30 turns include five commands its Bash rules refused.

The fixture's tickets are small (one function or one page, and its test), and the monorepo is measured on one job that changed three documents, so measure
again on its first code tickets. A cap hit leaves the job in `build` until a person starts it again, which is safe, only wasteful.

## Live runs

`factory/live/build.live.ts` is the on-demand suite. It is not matched by `npm test`, it is not a step
of `npm run verify`, and it spends money:

```
BUILD_LIVE_ISSUE=<n> node factory/live/build.live.ts
```

It needs a job already in `build` (past intake), a reachable `claude` and `gh`, and it opens a real
draft PR. Run it from a checkout of the repo that hosts the job, not from this one. It prints turns
and cost for each run. Intake costs $0.05 to $0.09 a run on top.

The proof repo is `Herman-Adu/factory-fixture`, re-installed at a template commit from PR #104, squashed as `95d9fba`; the fixture's PRs are #13,
#17 and #23. The factory serves many repos, so it is proved on one made for that. The first job in a product repo came after that proof (#200, `docs/e2e-proof.md`).

| Ticket | Case | Round | Outcome | Turns | Cost |
| --- | --- | --- | --- | --- | --- |
| #14 | first run, before the PR fix | 1 | BLOCKED: `gh pr create` denied | 20 | $0.276 |
| #18 | normal ticket | 1 | READY, PR #19, gate passes | 22 | $0.214 |
| #15 | `.github/CODEOWNERS`, protected path | 1 | BLOCKED, job to `needs-human`, nothing pushed | 4 | $0.072 |
| #20 | gate failure, bad setup | 1 | READY; gate then failed on the added check | 18 | $0.185 |
| #20 | | 2 | BLOCKED: the added check's script was not in the branch | 28 | $0.200 |
| #24 | gate fails, then passes | 1 | READY, PR #25; gate fails on `readme-lists-exports` | 25 | $0.211 |
| #24 | | 2 | READY; gate passes, both rounds' gate files kept | 18 | $0.208 |

Builder spend $1.37 over seven runs (mean $0.20, 19 turns). Run #14 failed on the defect below and
is counted anyway: it was the most expensive of the seven, so it set the first budget cap. Intake per
ticket: #18 $0.077, #24 $0.055, #20 $0.05 to $0.09, #15 $0.23 over three runs.

**Fixture readiness.** The fixture had the `ready-for-agent` queue label (the factory's queue label is now `ready-for-factory`; S1 ran before the rename), the `surface:contract` and
`surface:docs` labels, and a `checks.json` that runs (`typecheck`, `test`), but its installed template
predated the builder, so it was re-installed (PRs #13, #17). `surface:infra` was created for the
protected-path ticket. Each ticket carries acceptance criteria, and each READY `build.md` cites the
command output for every criterion.

What the runs showed:

- **A defect, found and fixed.** Run #14 finished the code, then was denied `gh pr create`: the
  permission check refuses a multi-line `--body` with a `#` heading, and with prompts off nobody can
  approve it. The builder then wrote the body to a file and passed that, and every run after it opened its
  draft PR. Since #189 the builder writes the text only, and the spine opens the PR.
- **Intake guards the front door.** The protected-path ticket was sent back as NEEDS-INFO twice (the
  path, then the surface label: `.github/` reads as `infra`). It reached the builder only after the
  author said the path was deliberate and relabelled it. Intake cost $0.23 across those three runs.
- **BLOCKED on a protected path is clean:** 4 turns, no commit, no push, no PR, and the report names
  the file.
- **Gate failure and round 2.** Run #24 was induced: `scripts/readme-lists-exports.mjs` (fixture PR #23)
  was on `main`, and its check was added to the main checkout's `factory/checks.json` between the build
  and the gate, as a new rule landing on main would. The gate failed, `job advance 24 build` made round
  2, the builder read `round-1-gate.md` and fixed the README, and the gate passed. The first attempt
  (#20) had the script only in the main checkout, not in the branch; the builder rightly stopped
  BLOCKED rather than invent the check. That is the behaviour wanted, but it is not a pass.
- **Left on the fixture:** drafts #19 and #25 are the evidence and stay open, and a stale remote branch
  from run #14 (`feat/14-add-initials-name`) remains.

## Against the v2 baseline

v2's builder (`.claude/agents/builder.md`, `factory/bin/gate`) is matched on: read the repo's
instructions first, follow its idioms, simplest change, run the repo's checks, verify each criterion
with evidence, stage explicit paths, only its branch is pushed, draft PR that closes the issue, never ready
and never merge, protected paths mean BLOCKED, one report whose first line is the status, a one-line
reply, a log kept per round. Differences:

- v2 attaches a `Stop` hook that runs the checks when the builder tries to finish. Ours cannot: the
  launch is `--restricted`, which ignores settings files. Instead the checks are listed in the prompt,
  and the gate runs them again right after. The builder still learns of a failure, one stage later.
- v2's builder runs on the host with your logins, pushes and opens the PR itself. Ours runs in a sandbox with neither; the spine does both.
- v2 gates `build.md` by trusting it. Ours also checks the branch, PR, draft state, closing line and
  tree itself, and ties the READY to the round.
- v2 resumes the same builder with a message each round. Ours starts a fresh run per round and hands
  it its last report, the last gate report and the last reviews as files.
- v2's builder starts the dev server on its own port and looks at the page for criteria that show on one. Ours does not: a
  regression, listed in `docs/v2-comparison.md`, Known gaps. The UI and UX reviewers look at it (`docs/reviewers.md`).
- v2 has a spec-writer step before the builder. Ours has none: tickets from `/to-tickets` carry
  acceptance criteria. Revisit if intake lets thin tickets through.

## Known limits

- The builder's sandbox is signed in to Claude, because the builder is Claude. The login itself stays on the host and `sbx` adds it on the way
  out, but code the builder runs can still ask Claude things at your cost while the sandbox is up, and could send what is in the sandbox there.
- An allowed host is allowed by name. Code in a sandbox can send the branch's own files to any host on the list, the package registry included.
- **The page of a UI review runs in a browser on this machine.** Its server is in the sandbox; its scripts run in a headless Chromium of the reviewer,
  with no login and nothing kept. Playwright limits what it requests to the app's origins and says that this is no security boundary: a redirect gets
  past it, so a page could reach an outside host, or another server on this machine, which the sandbox's list would refuse.
- A sandbox is removed when its run ends. A run that is killed leaves it, and what runs in it goes on: a builder until its budget or its time limit,
  which hold in there too. The job's next run of the same kind removes it, and so does the end of the job; `sbx ls` shows it as `factory-<issue>-...`.
- **Git LFS files stay pointers** in the job's worktree, and nothing brings their content into a sandbox: LFS is a filter, and it takes its server from a file in the branch.
  So a new file that LFS should hold is committed whole, unless the template has git-lfs, and then its content is not uploaded. A worktree a person set up
  can show its LFS files as changed once a job takes it over, and the job then stops on uncommitted changes: remove that worktree first.
  A merge driver does not run either: git's own merge takes its place, and what that cannot merge goes to `needs-human`.
- What the builder did not commit is lost with its sandbox. A run killed partway loses its commits too: they are brought out when it ends.
- Commits made in a sandbox are not signed: no signing key goes in. A repo whose rules require signed commits cannot take them.
- The app of a page review must be on localhost. An `environment` whose status gives another host, such as `https://wt7.test`, is refused: a
  sandbox's own names mean nothing to the browser here. An `environment` that starts containers needs their registry in `allowHosts`.
- The Bash rules keep the builder to its job, and are no wall: `node` and the repo's own package manager run any code. The wall is the sandbox. No
  other package manager is allowed, so the doctor fails a `factory/checks.json` that names one.
- A protected-path edit is caught after the run, not stopped mid-run.
- The caps come from runs on small tickets (one function or one page, and its test); see Caps.
- `node factory/bin/agent.ts json` reads the main checkout, as a job does, so it prints an agent change only after merge
  (`check` reads the checkout it is run from).
