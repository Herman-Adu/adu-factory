# The reviewers

A job that passes the gate reaches `review`. Run its reviewers with:

```
node factory/bin/job.ts review-run <issue>
```

Six agents, one file each in `factory/agents/`, all role `reviewer`, all read-only
(`Read, Grep, Glob, StructuredOutput`, and for `reviewer-ui` and `reviewer-ux` a browser, see "The running page"): `reviewer-spec`, `reviewer-standards`, `reviewer-ui`,
`reviewer-ux`, `reviewer-security`, `reviewer-schema`. `config.json` `routing` says which run for a job:
the `always` pair, plus those for each of its surfaces, plus those for its risk, each once.
`job reviewers <n>` prints the set.

## Surfaces, and what the diff adds

A job has one or more surfaces. They start as the ticket's `surface:*` labels: the reviewers of all of them
run, the risk floor is the highest among them (`riskFloor`), and one of `exclusiveSurfaces` makes the job
exclusive. At review the changed files have a say too. `surfacePaths` in `factory/config.json` maps a surface to
path patterns, written like `protectedPaths` (`**` crosses folders, `*` does not):

```
"surfacePaths": {
  "security": ["src/auth/**", "**/middleware.ts"],
  "schema": ["**/migrations/**"]
}
```

- A changed file that matches adds the surface, and so its reviewers. A moved or deleted file counts by its old path too.
- If the added surface has a higher floor, the job's risk rises to it, before the reviewers and their models are picked.
  Otherwise a wrong label would still get round the floor.
- The diff never takes a reviewer away. An added surface stays on the job in later rounds, even when the next
  build no longer touches that path, and also when the job is rejected and reopened: intake takes the ticket's current
  labels and keeps what the diffs added. It goes only when the surface is taken
  out of `config.json`, or a person starts over by removing the job's folder.
- `review-run` prints what was added. It ships empty (`{}`), and a config without it behaves the same: the labels alone decide.

The reviewers of a round are recorded in `job.json` (`routes`: the round, its reviewers and the surfaces its diff
added) before any of them runs. The stage rules, the approver, `job reviewers` and the dashboard read that record, so
they cannot disagree: the approver refuses to run while one of those reviews is missing. A round with no record (not
reviewed yet, driven by hand, or reviewed by an older version) is routed from the job's surfaces and risk.

## What a run does

1. Takes `review.lock` (one run per job; a lock left by a dead process is taken over).
2. Makes the worktree, reads the branch's diff against the base, and picks the round's reviewers (above).
   Refuses before spawning or recording anything if a routed reviewer has no agent file (the refusal names it), if the
   job is not in `review`, if the branch has no diff, if an earlier review cannot be read, or if `claude` is missing or too old.
3. If `reviewer-ui` or `reviewer-ux` is about to run, starts the branch's app ("The running page"). It is stopped once the
   reviewers have ended, whatever their outcome.
4. Records the reviewers on the job, writes the diff to `round-<n>/diff.patch`, and launches
   every routed reviewer that has no verdict yet this round **at once**, then waits for all of them.
5. Per reviewer: saves the raw result (`review-<lens>-raw.json`), accepts it or not, records the verdict
   with its `costUsd` and `raw`, and writes `round-<n>/review-<lens>.md`.
6. Once every routed reviewer has a verdict, the existing rules in `stages.ts` pick the stage: all
   APPROVE goes to `approve`; any CHANGES goes to `build` while rounds remain and to `needs-human` when
   they do not; REJECT or ESCALATE goes to `needs-human`.

The reviewer proposes, the spine disposes. The diff is handed over as a file, because a read-only agent
cannot run `git`; the ticket and the diff reach it as paths, never in the prompt, and the agent treats
both as data. A reviewer does not re-run the tests (the gate did).

A run that hit a cap, errored, or returned output that does not parse records nothing for that reviewer.
The job stays in `review`, the command exits 3 naming it, and running it again asks only the reviewers
still missing. A reviewer that reports `injection_suspected` is recorded as `ESCALATE`, whatever it said.
The verdict set is the job's existing `APPROVE`, `CHANGES`, `REJECT`, `ESCALATE`. A CHANGES with no finding, new or still open from an earlier round, is not accepted: the builder would have
nothing to act on.

`review-<lens>.md` starts with `VERDICT: <verdict>`, then `## Summary` (three to five bullets) and
`## Findings` (`file:line: text`). The next build round's prompt lists the previous round's reviews.

## The running page

`reviewer-ui` and `reviewer-ux` look at the branch's page as well as its diff. The app is the one `worktree.config.json` in
the main checkout describes (`devServer`, `devServers` or `environment`; README), so a branch cannot change the command
it is run with. The dev servers alone are started, and the environment only when the branch changes a file under `environment.paths` or there are no dev
servers (README, "Which servers a ticket needs"). The code is `factory/src/app-box.ts` (the app), `factory/src/page-run.ts` (the browser) and `factory/src/page.ts` (the rules).

- **One app per job, for both reviewers.** The engine starts it in a sandbox of its own that holds the job's branch (`docs/build-agent.md`,
  "The sandbox"), and a port on this machine leads to each of its services: the service's own when that is free here, else another. So two UI reviews can
  run at once, with a fixed port too. The sandbox a killed run left behind is removed first: it may serve an older round.
- **A browser each.** Playwright's MCP server, pinned in `page-run.ts` and fetched with `npx`, headless, keeping nothing between
  runs. The first review on a machine downloads the browser (about 440 MB with its headless build); later ones check for it in about a second. On
  Linux, Playwright's system libraries must be there already (`npx playwright install-deps`).
- **What the browser may do.** Its tools are the fixed list `PAGE_TOOLS`: open, look, click, type, resize. No script, no file upload.
  Its requests are limited to the app's own origins, and a file path outside its screenshots folder is refused; both were tried against the
  pinned version (`docs/e2e-proof.md`, "#146"), and no test repeats it. Playwright says the origin list is not a security boundary (a redirect
  gets past it); it is one more layer on an agent that is already read-only.
- **Screenshots** land in `round-<n>/page-<lens>/`. A review that says it viewed the page must name one exactly 1280 px wide and
  one exactly 390 px wide. The spine reads the sizes from the files, and does not accept the review without them. The review
  lists them under `## Page`, after what the reviewer saw.
- **What the app printed** is in `round-<n>/app.log`.

When the page is not looked at, `## Page` says so and why:

| Case | What happens |
| --- | --- |
| The repo starts no app | no browser; the review rests on the diff |
| The change shows on no page, such as a library function | the reviewer says how it knows; the review rests on the diff |
| The app's start fails, or it does not come up healthy | no browser; the reviewers get `app.log`. They are told to give CHANGES when the branch is the cause, else ESCALATE. The spine records an APPROVE as ESCALATE: nobody saw the page |
| The start never got to the branch: no safe sandbox to be had, two of the app's own services on one port, an `environment` address that is not on localhost, or an `environment.status` that cannot be read, as with no container engine | the run is refused before any spend; put it right and run it again |
| The page or the browser fails the reviewer | any verdict but APPROVE counts, and says the page was not looked at. An APPROVE is not accepted; running it again asks that reviewer only |
| A reviewer says it viewed the page, and its screenshots are missing, unreadable or not at both widths | not accepted; running it again asks that reviewer only |
| The app's sandbox cannot be removed, or what the app printed cannot be read | the verdicts stand; the command says which and exits 1 |

Containers that `environment.start` runs are inside the job's sandbox, so their ports and names clash with no other job's.

## From round 2: a reviewer settles its own earlier findings

Before anything is launched, the run reads each reviewer's own earlier reviews from the job folder (the
raw file each verdict names in `job.json`). From round 2 its prompt names two more files: its review from
the last round it spoke in, and `round-<n>/earlier-<lens>.md`, a numbered list of its findings that are
not settled yet. Like the ticket and the diff, they are handed over as paths and treated as data.

- **Every finding is answered**, by number, as `fixed`, `open` or `withdrawn` (it was wrong or no longer
  applies), with a note. The schema asks for exactly that many answers and `acceptReview` refuses a review
  that skips, repeats or invents one, so a finding cannot be passed over in silence.
- **An open finding stays on the list** in every later round until it is settled. A round whose gate failed
  has no reviews and loses nothing.
- **An open finding blocks** when the reviewer withheld its APPROVE over it: it gave CHANGES, REJECT or
  ESCALATE with the finding new or still open. If it later approves with that finding still open, the
  spine records CHANGES. A finding that only ever came with an APPROVE is a note: it is reported as still
  open but does not block. What counts is the verdict the reviewer gave, not one the spine recorded
  instead.
- **A suspected injection settles nothing.** The answers in such a review are ignored, and what it found
  blocks, whatever its verdict said.
- **A person can overrule a finding.** What they write with `job feedback` (`feedback-<k>.md`) is named in
  every reviewer's prompt, and a reviewer may answer `withdrawn` because of it. Resuming the job without
  saying so settles nothing. The builder is given the same files, so it does not fix what a person accepted.
- **The builder cannot rewrite the record.** It works in a sandbox on copies of the ticket, the feedback, the gate reports
  and the reviews, and only its own report and PR text are taken back (`docs/build-agent.md`, "The sandbox").
- `review-<lens>.md` gains `## Earlier findings`, one line each (`fixed`, `withdrawn`, `still open,
  blocking` or `still open, note`), so the next builder and the approver see what is left.

An earlier review that cannot be read is a refusal before any spend. A verdict a person set with `job verdict`
has no raw file, so it adds no findings.

## Decision: the UX lens (matches v2)

v2 routes a `ui` change to a UX lens and a UI lens. Ours has both: `routing.bySurface.ui` is
`["reviewer-ui", "reviewer-ux"]`. They are two agents, not one, so each has a short prompt with one job:
UI is states, accessibility and fit with the design system; UX is the flow, the wording and recovery.
Folding UX into UI would give one reviewer two lenses and a long prompt, and v2's split is the baseline.
The price is one more review on every `ui` job.

## Decision: model by risk (matches v2)

v2 picks a reviewer's model from the job's risk. Ours does the same through `config.json`:

```
"reviewerTiers": {
  "byRisk": { "low": "standard", "medium": "strong", "high": "strong" },
  "byName": { "reviewer-security": "strong" }
}
```

`byName` wins over `byRisk`, which wins over `models.reviewer`. A job's risk is set by intake and floored
by its surfaces (`riskFloor`), so a security, schema or infra job is never reviewed on the cheap tier. The
tier names resolve through `tiers`/`DEFAULT_TIERS`; `agent check` proves every tier resolves at every risk.
There is no tier above `strong` today, so "the strongest for security" is `strong`; `byName` pins it there even if `byRisk` is later loosened. The tiers are a quality decision (a low-risk change is local and easily undone, so a lighter model is
enough to judge it); they are **not** justified by measured cost, which is below.

## Caps and cost

Launched with `--max-turns 30` (60 with a page to look at) and `--max-budget-usd 2` (`REVIEW_MAX_TURNS`, `PAGE_REVIEW_MAX_TURNS`, `REVIEW_MAX_BUDGET_USD` in
`factory/src/review-launch.ts`), and a 15 minute timeout. A cap hit ends the run with `error_max_turns`
or `error_max_budget_usd`, which `acceptReview` rejects.

**The page adds turns.** Thirty live reviews with a small page to look at on 2026-12-27 (`sonnet`, throwaway repos; `docs/e2e-proof.md`, "#146") took 9 to 20
turns and $0.030 to $0.085 each. In two whole jobs on the fixture (2026-12-29, risk low, so `sonnet`), the first on a page with no controls, the
second on the same page with three parts that open:

| Reviewer | #107, round 1 | #107, round 2 | #109 |
| --- | --- | --- | --- |
| `reviewer-ui` (page) | 19 turns, $0.119 | 20 turns, $0.085 | 29 turns, $0.177 |
| `reviewer-ux` (page) | 16 turns, $0.108 | 22 turns, $0.133 | 27 turns, $0.146 |
| `reviewer-spec` | 10 turns, $0.077 | 7 turns, $0.064 | 12 turns, $0.093 |
| `reviewer-standards` | 14 turns, $0.099 | 12 turns, $0.083 | 12 turns, $0.089 |

**The page cap is 60 since #232.** It was 40, 1.4 times the largest of these 36 page reviews (29 turns). The page with controls came with
seven more turns, and a review that hits the cap is not recorded, so its cost is lost. 60 is about twice the largest, the rule the builder's turn cap follows
(`docs/build-agent.md`, "Caps"). A page with many states will need more: measure again on the first real one.

**The cap without a page stays at 30.** It is 1.8 times the largest of the 55 such reviews in the fixture's job records (17 turns, `reviewer-standards` on #30).

**Partly measured.** `docs/e2e-proof.md` ("Model tier for the proof") has the cost per reviewer from the live
proof; the largest of any job since is $0.243 (`reviewer-standards` on #98). A review's turns are in the job folder's `review-<lens>-raw.json`. Only one
comparison between tiers is recorded (S3 in the same file). The budget cap of $2 is not set from the runs, eight times the largest: it is a ceiling
chosen to stop a runaway. To measure again, run the on-demand suite on a job in `review`, then write the observed turns and cost per reviewer and tier
in this section and re-set the caps to about twice the largest run observed:

```
REVIEW_LIVE_ISSUE=<n> node factory/live/review.live.ts
```

It spends money, so `npm test` and CI never run it. It prints each reviewer's verdict, cost and turns.
`job summary` already totals the cost of the reviews with the rest of the job.

## Against the v2 baseline

Matched: one reviewer per lens, read-only; each reads the diff and the criteria; one verdict from the same
four words; a short summary and findings with file and line; reviewers run in parallel and the job waits
for all; the UI and UX reviewers use the running page at a desktop and a phone width; REJECT and ESCALATE go to a person; a lens for UX and one for UI; model chosen by risk; ticket
text is data; from round 2 a reviewer re-reads its own last review. Ours adds: every earlier finding must
be answered and an open one blocks (above), the screenshots are kept and checked by the spine (v2's are not asked for by name), the app and the
browser are started by the spine so a reviewer needs no shell (v2's have Bash), the changed files can add reviewers the labels did not ask for (above), the spine checks the answer against a schema and records cost
per reviewer, a reviewer that fails stays missing rather than being skipped, and a missing reviewer agent
is a refusal before any spend.

## Known limits

- No reviewer sees the commit log: the diff comes as one file. v2's reviewers read it, and its `reviewer-code` also judges the messages. Ours
  does not (`docs/v2-comparison.md`, Known gaps).
- The UI and UX reviewers share one running app, where v2's start one each. A page that kills the server for one takes it from the other too, which
  then reports a page it could not open (seen live, `docs/e2e-proof.md`, "#146").
- The path map is only as good as its patterns, and no live run has added a reviewer from a diff yet: it is unit-tested.
- If the diff adds an exclusive surface while another job with that surface is running, both run on. The queue
  starts no third one, and the gate before a merge runs on the merged base.
- Settling earlier findings has been shown live once, for a finding that was fixed and for a note left open (`docs/e2e-proof.md`, "#189"). A blocking one left open under an APPROVE is unit-tested only.
- Turns per review are not in `job.json`, only in the raw result beside it, and the cost by tier is barely measured.
- A finding can name a line that is not in the file: reviewers are told to give the file's own number, and two reviews after that still gave the diff's. Nothing checks it.
- The engine knows another app on the port for a stranger only once the branch's own command has ended. A command that lives on without its
  port is believed: a watcher that waits for a change, or one that is still starting when another app takes the port.
- The page is one the app shows without signing in: the reviewers are told not to sign in or submit a form, as v2's are.
- Fonts, pictures and embeds from other sites are blocked, so a page that depends on them looks different to the reviewer. It is told so.
- A repo with a UI and no app in `worktree.config.json` gets reviews of the diff only. Each says so; nothing else warns.
- The builder does not look at the page it builds. v2's does (`docs/v2-comparison.md`, Known gaps).
- `agent check` reads the main checkout, so it lists the reviewers only after merge.
