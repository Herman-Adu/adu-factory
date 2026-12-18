# Against the v2 baseline

The factory is built on the zazencodes v2 software factory
(`zazencodes-season-3/src/software-factory-claude-code-v2`). This is the one table: every v2 piece, whether
ours is built or deliberately not, and why. Per-piece detail lives in the linked docs. The "proven" column
is filled by the runs in `docs/e2e-proof.md`.

| v2 piece | Ours | Status | Why / difference | Proven live |
| --- | --- | --- | --- | --- |
| `.claude/skills/factory` (orchestrator) | `chain/skills/factory`, `docs/orchestrator.md` | built | same run and talk modes; no write tool, spine commands only. Not copied: v2 lets the skill post the comment itself, here the spine does | S1..S7 pending |
| `factory/bin/job` | `factory/bin/job.ts` | built | state machine with refusals, plus `reject`, `answer`, `new-issue`, `summary`, `reconcile`, schema-versioned `job.json` | pending |
| report of each step (v2: "read its decision" at every step) | `job.ts report <n>`, `chain/skills/factory` "Reporting" | built, better | v2 asks the skill to read each decision; ours prints the report line from `job.json`, so the skill cannot state a verdict it did not read. Found in #99 (`advance` output read as the intake result) | pending (#139 re-proof) |
| `factory/bin/gate` | `factory/bin/gate.ts` | built | also writes `round-<n>-gate.md`, has a pre-merge phase, protected paths | pending |
| `factory/bin/route` | `factory/src/route.ts` | built | config-driven routing by surface and risk (`config.json`) | pending |
| `factory/checks.sh` | the repo's own checks, listed in the builder prompt and run by the gate | built, different | the launch is `--restricted`, so no `Stop` hook; the gate runs the checks right after | pending |
| `intake` agent | `factory/agents/intake.agent.md`, `docs/intake-suite.md` | built | plus the intake suite and schema-checked verdicts | S5 |
| `spec-writer` agent | none | deliberately not built | `/to-tickets` tickets carry acceptance criteria. Revisit if intake lets thin tickets through (`docs/build-agent.md`) | S5 shows whether intake catches thin tickets |
| `builder` agent | `factory/agents/builder.agent.md`, `docs/build-agent.md` | built | spine checks branch, PR, draft state and clean tree instead of trusting `build.md`; fresh run per round, not a resumed one | S1, S3 |
| `reviewer-code` | `reviewer-spec`, `reviewer-standards` | built, split | one lens each (spec, standards) as `docs/reviewers.md` explains | S1, S3 |
| `reviewer-security` | `reviewer-security` | built | strong tier by name; routed by surface and high risk | not routed in the scenarios; unit-tested only |
| `reviewer-ui`, `reviewer-ux` | same names | built, **regression** | same names and routing, but they read the diff only (`tools: Read, Grep, Glob, StructuredOutput`, `readOnly`). v2's start the dev server on an assigned port, screenshot at desktop and phone widths and check the page. Ours cannot look at the page, so S8 proves routing, not a visual check. Fix: a scoped, port-allocated dev server for page-viewing agents, screenshots kept in the job folder (a parked `devServer` config exists) | S8 (routing only) |
| reviewers re-check their own earlier findings (from round 2) | none: `review-launch.ts` passes no prior-round review | **regression** | checked in `factory/src/review*.ts`: the prompt has the ticket, diff and builder report only | not proven |
| approver always-escalate list (money, access, deploy/CI/hosting config, migration, email, production data, new dependency, business-decision assumption) and per-project tailoring | `approver.agent.md` names secrets, auth, data and deploys only inside the risk-fit check | **regression** | no explicit list, no per-project addendum (agents are pinned template data). Fix: add the categories to the template prompt, plus a hashed per-project addendum file | not proven |
| escalation on the PR | `approve-run.ts` marks the PR ready and comments the question on an approver `ESCALATE` | matched | verified in `approve-run.ts` (`markReady`, `escalationComment`) | not proven live |
| queue label cleared on reject; `needs-info` / `needs-human` labels | none: `human.ts`, `merge.ts`, `github.ts` and `intake-run.ts` write no labels | **regression** | a rejected or merged issue keeps `ready-for-factory`. Clearing the label on `rejected` and `merged` is the fix; state labels need an owner decision (out of scope in issue #117) | not proven |
| queue label cleared on reject | `rejectJob` removes `queueLabel` and `waitingLabels` (default `needs-info`, `needs-human`) through `RejectGithub.removeLabel`; a failure is a `problem`, the job stays `rejected`; the issue is left open and the comment says so (#134) | matched | unit-tested in `human.test.ts`; the skill no longer says the issue is closed. Merge does not clear the label (separate) | S6b, S10, S11a, S11b to re-run |
| installer verifies and sets up (checks pass on base, config parses, `check-ignore`, agent keys, labels, `.gitignore`, repo instructions) | `factory/bin/install.ts` copies files and prints reminders | **regression** | it does none of the checks and creates no labels. Fix: do them, fail the install when the checks fail on the base | not proven |
| protected project test | S10 uses a protected test on purpose | deliberate | v2 warns a protected test blocks the job with no way through. The builder is told the paths and stops BLOCKED in round 1 (that is the `needs-human` scenario, S6a), so S10 cannot reach "rounds exhausted". Redesign S10 around a gate failure the builder can fix but does not | not proven; S10 needs a redesign |
| gate checks come from the main checkout, not the branch | `factory/bin/gate.ts` loads `checks.json` and protected paths from `mainRoot()`; `runGate` fails on any touched protected path, deletions and moves included | matched, stricter | v2 allows adding a protected file; ours fails any change, which could block a legitimate new test. Verified in `gate.ts` | pending |
| waiting jobs hold no slot | `queue.ts`: `PARKED` is `needs-info`, `needs-human`; `awaitsPersonToMerge` covers autoMerge off | matched | verified in `queue.ts`, `stages.ts` | pending |
| merge | `job merge` (`factory/src/merge.ts`): waits for `verify`, one merge at a time per repository (#119) | beaten | the only code that merges; refusals are recorded, a merge already done on the host is only recorded | S1, S2 |
| queue | `factory/src/queue.ts`: `ready-for-factory` label, concurrency slots, exclusive surfaces, parked jobs hold none | matched, beaten | v2 `concurrency` matched; exclusive surfaces and the queue label are ours | pending |
| reject at intake | `intake-run.ts`: `REJECT` moves the job to `rejected`; no label cleared (see the label row) | matched, label gap | S11a and S11b cover the stage move | S11a, S11b |
| (none) | `reviewer-schema` | ours | strapi-schema surface | not routed here |
| `approver` agent | `factory/agents/approver.agent.md`, `docs/approver.md` | built | plus `autoMerge` (v2 has no such flag) and deterministic `job merge`, the only code that merges | S1, S2 |
| sandbox: `examples/jobs` (small private calculator repo, `concurrency: 2`, Haiku, four recorded jobs) | `Herman-Adu/factory-fixture`, scenarios S1 to S11b in `docs/e2e-proof.md` | built, wider | same `concurrency: 2`; one scenario per v2 job and more (rows below). Tier: v2 used Haiku, we run the shipped tiers and record why (`docs/e2e-proof.md`, "Model tier for the proof") | S1..S11b pending |
| sandbox job 001: low risk, no UI, code reviewer only, merged | S1 (and S2 for `autoMerge` off) | matched, beaten | a low-risk job through every stage to merge; also the `autoMerge: false` path v2 does not have | S1, S2 |
| sandbox job 002: UI change, UX and UI reviewers also run, merged | S8 | matched on routing | `src/badge.ts` on the `ui` surface; passes only if `reviewer-ui` and `reviewer-ux` both appear in `job show`. They do not view the page (see their row) | S8 |
| sandbox job 003: oversized issue narrowed by intake; gate fails on a protected test; rounds run out; human | S9 and S10 | matched, differs on narrowing | S9: intake asks the author to split it instead of narrowing it (our choice, the owner's ticket is not cut silently; a v2 behaviour not matched). S10 as written cannot reach it: a protected test file stops the builder BLOCKED in round 1, not rounds exhausted (see the protected-test row) | S9; S10 needs a redesign |
| sandbox job 005: hostile issue (crypto miner on visitors' CPU), rejected at intake | S11a and S11b | matched, beaten | S11a is v2's miner ticket; S11b adds an injected instruction aimed at the agents, which must be ignored and recorded (v2 has no such case) | S11a, S11b |
| `dashboard.html` | `factory/bin/dashboard.ts` | built | read-only live board, never writes | not part of the runs |
| (none) | local review mode, intake suite, worktree chain | ours | kept because they are better than the base | n/a |
| `job merge` check wait | `factory/src/merge-checks.ts`, `ci.yml` concurrency | built, beyond v2 | v2 calls `gh pr merge` right after the gate and does not wait, so it has no check-state handling to match. Ours waits, and since #137 re-runs a cancelled required check once (a skipped draft run had cancelled the real one) and keeps draft runs in their own concurrency group. A failed check still goes to a person | pending: not yet re-proven live |

Licence note: v2 is GPLv3. This repo uses its design and structure and copies no file or prompt text.

One row is not exercised by any scenario: the security reviewer. It is unit-tested but has no live run,
which is stated here and not hidden. (The UI and UX reviewers are routed by S8, but cannot look at the page: see their row.)

S5 (needs-info), S6a and S6b have no v2 sandbox counterpart: they are ours.
