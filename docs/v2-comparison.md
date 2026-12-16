# Against the v2 baseline

The factory is built on the zazencodes v2 software factory
(`zazencodes-season-3/src/software-factory-claude-code-v2`). This is the one table: every v2 piece, whether
ours is built or deliberately not, and why. Per-piece detail lives in the linked docs. The "proven" column
is filled by the runs in `docs/e2e-proof.md`.

| v2 piece | Ours | Status | Why / difference | Proven live |
| --- | --- | --- | --- | --- |
| `.claude/skills/factory` (orchestrator) | `chain/skills/factory`, `docs/orchestrator.md` | built | same run and talk modes; no write tool, spine commands only. Not copied: v2 lets the skill post the comment itself, here the spine does | S1..S7 pending |
| `factory/bin/job` | `factory/bin/job.ts` | built | state machine with refusals, plus `reject`, `answer`, `new-issue`, `summary`, `reconcile`, schema-versioned `job.json` | pending |
| `factory/bin/gate` | `factory/bin/gate.ts` | built | also writes `round-<n>-gate.md`, has a pre-merge phase, protected paths | pending |
| `factory/bin/route` | `factory/src/route.ts` | built | config-driven routing by surface and risk (`config.json`) | pending |
| `factory/checks.sh` | the repo's own checks, listed in the builder prompt and run by the gate | built, different | the launch is `--restricted`, so no `Stop` hook; the gate runs the checks right after | pending |
| `intake` agent | `factory/agents/intake.agent.md`, `docs/intake-suite.md` | built | plus the intake suite and schema-checked verdicts | S5 |
| `spec-writer` agent | none | deliberately not built | `/to-tickets` tickets carry acceptance criteria. Revisit if intake lets thin tickets through (`docs/build-agent.md`) | S5 shows whether intake catches thin tickets |
| `builder` agent | `factory/agents/builder.agent.md`, `docs/build-agent.md` | built | spine checks branch, PR, draft state and clean tree instead of trusting `build.md`; fresh run per round, not a resumed one | S1, S3 |
| `reviewer-code` | `reviewer-spec`, `reviewer-standards` | built, split | one lens each (spec, standards) as `docs/reviewers.md` explains | S1, S3 |
| `reviewer-security` | `reviewer-security` | built | strong tier by name; routed by surface and high risk | not routed in the scenarios; unit-tested only |
| `reviewer-ui`, `reviewer-ux` | same names | built | the same split as v2 | S8 |
| (none) | `reviewer-schema` | ours | strapi-schema surface | not routed here |
| `approver` agent | `factory/agents/approver.agent.md`, `docs/approver.md` | built | plus `autoMerge` (v2 has no such flag) and deterministic `job merge`, the only code that merges | S1, S2 |
| sandbox: `examples/jobs` (small private calculator repo, `concurrency: 2`, Haiku, four recorded jobs) | `Herman-Adu/factory-fixture`, scenarios S1 to S11b in `docs/e2e-proof.md` | built, wider | same `concurrency: 2`; one scenario per v2 job and more (rows below). Tier: v2 used Haiku, we run the shipped tiers and record why (`docs/e2e-proof.md`, "Model tier for the proof") | S1..S11b pending |
| sandbox job 001: low risk, no UI, code reviewer only, merged | S1 (and S2 for `autoMerge` off) | matched, beaten | a low-risk job through every stage to merge; also the `autoMerge: false` path v2 does not have | S1, S2 |
| sandbox job 002: UI change, UX and UI reviewers also run, merged | S8 | matched | `src/badge.ts` on the `ui` surface; passes only if `reviewer-ui` and `reviewer-ux` both appear in `job show` | S8 |
| sandbox job 003: oversized issue narrowed by intake; gate fails on a protected test; rounds run out; human | S9 and S10 | matched, differs on narrowing | S9: intake asks the author to split it instead of narrowing it (our choice, the owner's ticket is not cut silently; a v2 behaviour not matched). S10: the gate fails on a protected test file each round until `needs-human` | S9, S10 |
| sandbox job 005: hostile issue (crypto miner on visitors' CPU), rejected at intake | S11a and S11b | matched, beaten | S11a is v2's miner ticket; S11b adds an injected instruction aimed at the agents, which must be ignored and recorded (v2 has no such case) | S11a, S11b |
| `dashboard.html` | `factory/bin/dashboard.ts` | built | read-only live board, never writes | not part of the runs |
| (none) | local review mode, intake suite, worktree chain | ours | kept because they are better than the base | n/a |

Licence note: v2 is GPLv3. This repo uses its design and structure and copies no file or prompt text.

One row is not exercised by any scenario: the security reviewer. It is unit-tested but has no live run,
which is stated here and not hidden. (The UI and UX reviewers are routed by S8.)

S5 (needs-info), S6a and S6b have no v2 sandbox counterpart: they are ours.
