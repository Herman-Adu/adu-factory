# Rung block

The work chain runs one station per terminal session, and the person never
returns to a finished session. So every station ends by printing the rung block
as the last thing in its final message, so the next rung can be pasted into a
new terminal without a question.

**The block is printed by code, never composed.** The template lives only in
`scripts/worktree/rungs.mjs`. Run

```
node scripts/worktree.mjs rungs <issue>
```

and paste its stdout verbatim as the last thing in the final message. Do not
retype, reorder or "fix" it. A `Stop` hook (`.claude/settings.json`) refuses a
station turn whose final message lacks the `Rungs for Issue` header.

## What the script reads

| Rung | Ticked when |
|---|---|
| `start-work` | a worktree exists for the issue's branch |
| `implement` | the branch is at least one commit ahead of `origin/<base>` |
| `make-pr` | a PR exists for the branch (`(PR #<pr>)`); before that the placeholder `#<PR n>` stands |
| `resolve-review-suggestions` | a PR exists, a review has landed on it, and zero review threads are unresolved (`(no threads)` or `(<n> resolved)`). Before any review it reads `(awaiting review)`; open threads name the blocker |
| `verify` | `<worktree git dir>/verify.json` holds `{sha}` equal to the current head; a new commit un-ticks it |
| `finish-work` | never: it is the last rung |

`← next:` marks the first unticked rung. Thread state needs GraphQL; where that is blocked (cloud sessions) the rung reads `(review threads unreadable)` and stays unticked, failing closed.

The flow: `make-pr` ends with `← next: resolve-review-suggestions` (awaiting review); after the review the resolve station fixes threads, waits for the review of the new head, and with no thread left open **runs `verify` itself**, so the user's only manual rung after it is `finish-work`. If it stops without verifying, it says why. `scripts/verify.mjs` writes the verify
marker, and only after a complete pass.

## Rules

- **Numbers**: `start-work`, `implement` and `finish-work` take the ISSUE number;
  `resolve-review-suggestions` takes the PR number.
- **Paths** are real: the worktree and the canonical root come from git, never a
  bare skill name, a `cd`, or a branch switch.
- Leading slashes are omitted on purpose: it is a format, not a command to run.
- **After `finish-work`** there is no block. Offer the next issue and give its
  `start-work #<n>` rung.
- `implement` is vendored and cannot carry this itself; the `CLAUDE.md` line
  covers it, including after its code-review fixes.
