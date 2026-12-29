# Triage Labels

The skills speak in five canonical triage roles. This maps them to the label
strings in this repo's tracker. Defaults kept — the label string equals the
role name.

| Role in mattpocock/skills | Label in our tracker | Meaning                                  |
| ------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`            | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`              | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`         | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`         | `ready-for-human`    | Requires human implementation            |
| `wontfix`                 | `wontfix`            | Will not be actioned                     |

When a skill names a role ("apply the AFK-ready triage label"), use the
right-hand string. Edit that column to match any vocabulary you adopt later.

None of these labels may exist on the repo yet. Create one on first use:
`gh api "repos/{owner}/{repo}/labels" -f name=needs-triage -f color=ededed`.

`no-diff` is not a triage role: it says what the ticket produces. Put it on a decision or
research ticket whose result goes on the issue and changes nothing in the repo. The work
chain then makes no worktree and prints a ladder of its own (`docs/agents/rungs.md`). The
installer and `factory/bin/setup.ts` create this label.

`ready-for-agent` is for the work chain only. The factory queues a different label,
`ready-for-factory` (`queueLabel` in `factory/config.json`), and refuses a ticket carrying both, or its own label and `no-diff`.
