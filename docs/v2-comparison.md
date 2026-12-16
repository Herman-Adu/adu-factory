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
| `reviewer-ui`, `reviewer-ux` | same names | built | the same split as v2 | not routed (no `ui` ticket); unit-tested only |
| (none) | `reviewer-schema` | ours | strapi-schema surface | not routed here |
| `approver` agent | `factory/agents/approver.agent.md`, `docs/approver.md` | built | plus `autoMerge` (v2 has no such flag) and deterministic `job merge`, the only code that merges | S1, S2 |
| `dashboard.html` | `factory/bin/dashboard.ts` | built | read-only live board, never writes | not part of the runs |
| (none) | local review mode, intake suite, worktree chain | ours | kept because they are better than the base | n/a |

Licence note: v2 is GPLv3. This repo uses its design and structure and copies no file or prompt text.

Two rows are not exercised by any scenario (security, UI and UX reviewers). They are unit-tested but have
no live run, which is stated here and not hidden.
