# Issue tracker: GitHub (REST only)

Issues and specs live as GitHub issues on the repo that `origin` points to
(`git remote get-url origin`). Run `gh api` inside the checkout and type
`{owner}/{repo}` literally: gh fills it in.

**A remote named `upstream` or `github` wins over `origin`** when gh fills it in,
so in a fork, or a repo synced from a template, the call can go to the wrong
repo. Where `git remote` lists either, name `origin`'s repo in the same command
as every call, since a variable set in one tool call is gone in the next:
`GH_REPO=<owner>/<name> gh api ...`, or in PowerShell
`$env:GH_REPO = "<owner>/<name>"; gh api ...`.

## Use `gh api`, never `gh issue` / `gh pr`

Every `gh issue *` and `gh pr *` subcommand routes through GitHub's GraphQL
endpoint, which is **blocked in Claude Code cloud sessions** and fails with:

```
HTTP 403: GitHub GraphQL is not available from Claude Code sessions
```

This is environmental, not a credentials problem — `gh auth status` also
reports a false "token is invalid" while REST works fine. Reach for
`gh api "repos/{owner}/{repo}/..."` from the start.

## Operations

Of the placeholders below, gh fills in only `{owner}` and `{repo}`; replace the
rest yourself. Keep the quotes: PowerShell fails on a bare `{...}`.

- **Create**: `gh api "repos/{owner}/{repo}/issues" --input issue.json` where the JSON
  holds `title`, `body`, `labels`. Build the JSON with a heredoc or `python3
  -c 'import json…'` so the body's newlines and backticks survive.
- **Read**: `gh api "repos/{owner}/{repo}/issues/{n}"` and
  `gh api "repos/{owner}/{repo}/issues/{n}/comments"`.
- **List**: `gh api "repos/{owner}/{repo}/issues?state=open&labels=X&per_page=100"`
- **Comment**: `gh api "repos/{owner}/{repo}/issues/{n}/comments" -f body="..."`
- **Label**: `gh api "repos/{owner}/{repo}/issues/{n}/labels" -f "labels[]=..."`;
  remove with `-X DELETE .../labels/{label}`.
- **Close**: `gh api -X PATCH "repos/{owner}/{repo}/issues/{n}" -f state=closed`

## Sub-issues and blocking edges (REST)

`/to-tickets` and `/wayfinder` need parent links and blocking edges. Their
GitHub template uses `gh issue create --parent` / `--blocked-by`, which need
`gh` 2.94+ and go through GraphQL. Use REST instead:

- **Make a sub-issue**: `gh api "repos/{owner}/{repo}/issues/{parent}/sub_issues" -F sub_issue_id={id}`
- **Add a blocker**: `gh api "repos/{owner}/{repo}/issues/{n}/dependencies/blocked_by" -F issue_id={id}`
- **Read**: `.../issues/{n}/sub_issues`, `.../dependencies/blocked_by`,
  `.../dependencies/blocking`. The `sub_issues_summary` and
  `issue_dependencies_summary` fields on the issue are for display only:
  they lag (below), so never decide whether a ticket can start from them.

`{id}` is the issue's numeric **`id`** (the database id) from the REST
response, not its `#number` or `node_id`. The v1.3.2 tracker template in
`.claude/skills/setup-matt-pocock-skills/issue-tracker-github.md` documents
the same calls.

Notes from use:
- **The summary lags.** Right after a write, `issue_dependencies_summary` can still read `blocked_by: 0` while the `dependencies/blocked_by` list already shows the blocker. Anything deciding "can this ticket start?" reads the **list**, never the summary.
- **Make a sub-issue** with `-F sub_issue_id={id}`; the `sub_issues` list reads it back.

Publish blockers first so their ids exist when the dependent ticket is made.

**The REST `/issues` collection includes pull requests.** GitHub shares one
number space, and a PR comes back as an issue with a `pull_request` key.
Filter every list: `--jq '[.[] | select(.pull_request == null)]'`. Omitting
this is how a triage queue silently fills with PRs.

## Reviews on a pull request

`gh api "repos/{owner}/{repo}/pulls/{n}/reviews" --input review.json`, with `event` set
to `COMMENT`. GitHub refuses `APPROVE` on your own PR with a 422, so a review
of your own work is always a comment — say so in the body rather than
implying approval.

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external
PRs as feature requests; `/triage` reads this flag.)_

When `yes`, use `repos/{owner}/{repo}/pulls` and keep only `author_association` of
`CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR` or `NONE`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue (above).

## When a skill says "fetch the relevant ticket"

Read the issue and its comments (above).

## Sprints

A sprint is an open issue labelled `sprint`. Its sub-issues, in order, are the
plan; facts about a ticket are comments on that ticket. A sprint is done when it
has sub-issues and all are closed. With several open sprint issues, the lowest
number that is not done is current.

`node scripts/worktree.mjs next` prints the first open, unassigned sub-issue with
no open blocker, and `finish` prints the same after teardown. Any closed blocker
releases its dependants, including one closed as not planned. The factory's
frontier is stricter (it wants a merged PR), so a ticket closed without one is
not a safe blocker for factory jobs. `start-work` claims
the ticket with `node scripts/worktree.mjs claim <n>`.

Done sprints up to the current one (all of them when none is current) are named
first, with the instruction to run the retro and close them. Open issues that
are a direct sub-issue of no open sprint are counted on the last line, the ten
newest named: add each to a sprint, or leave it out on purpose. A sub-issue of a
ticket is not a direct one, so it is counted too.

## Wayfinding operations

Used by `/wayfinder`. The **map** is one issue; **children** are its tickets.

- **Map**: an issue labelled `wayfinder:map`, with the body the skill gives
  under "The map body".
- **Child ticket**: `gh api "repos/{owner}/{repo}/issues/{n}/sub_issues" -F
  sub_issue_id=<child-db-id>`. Where sub-issues are unavailable, use a task
  list in the map body and `Part of #<map>` atop the child. Label
  `wayfinder:<research|prototype|grilling|task>`.
- **Blocking**: `gh api --method POST
  "repos/{owner}/{repo}/issues/{child}/dependencies/blocked_by" -F
  issue_id=<blocker-db-id>`. That is the numeric **database id** from
  `gh api "repos/{owner}/{repo}/issues/{n}" --jq .id`, not the `#number` or `node_id`.
  Fall back to a `Blocked by: #<n>` line. Unblocked when every blocker closes.
- **Frontier**: the map's open children, dropping any with an assignee or
  with an open blocker in `gh api "repos/{owner}/{repo}/issues/{n}/dependencies/blocked_by"
  --jq '[.[] | select(.state == "open")] | length'` (non-zero means blocked);
  map order wins. Read that list, not `issue_dependencies_summary`, which
  lags a fresh edge (see *Sub-issues and blocking edges* above).
- **Claim**: `gh api -X POST "repos/{owner}/{repo}/issues/{n}/assignees" -f
  "assignees[]=$(gh api user --jq .login)" --jq '[.assignees[].login]'` —
  the session's first write. Use the real login: REST **silently ignores**
  `@me` (it returns no assignees and no error; verified 2026-11-27), so a
  claim made with it looks done but is invisible to other sessions. Check
  the returned list contains the login before working the ticket.
- **Resolve**: comment the answer, close, then append a context pointer to the
  map's Decisions-so-far.
- **Closeout**: when the frontier is empty, check whether the map is done.
  1. List every open child: `gh api --paginate
     "repos/{owner}/{repo}/issues/{map}/sub_issues?per_page=100" --jq '.[] |
     select(.state == "open") | {number, title, assignees: [.assignees[].login]}'`.
     An empty frontier does not prove there are none: a claimed or blocked child
     is open but not on it. Where the children are a task list, read that list.
  2. Read the map's "Not yet specified".
  3. If either holds anything, the map stays open: report what is left and stop.
  4. Check that each closed child that was decided has its pointer in
     Decisions-so-far, and append any that is missing. A child closed as out of
     scope has none; its line is under "Out of scope".
  5. Comment on the map how the destination was reached, then close the map.
