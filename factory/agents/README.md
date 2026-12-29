# Agents

Agents are pinned data: one `<name>.agent.md` per agent, shipped by the template
and installed with the spine. The spine launches them with
`claude -p --agents <json>`; they are never copied into `.claude/agents/`.

```
---
description: Rates the risk of a ticket and says whether it is ready.
role: intake
tools: Read, Grep, Glob
readOnly: true
---
The prompt.
```

The example is valid as written: the loader reads everything after the colon as
the value, so keep notes out of the frontmatter lines. A test parses this block,
so it cannot drift from the loader.

- `description`: one line. The orchestrator sees it, so keep it short.
- `role`: one of `intake`, `builder`, `reviewer`, `approver`.
- `tools`: required, comma-separated. An agent with no `tools` line inherits every tool.
- `readOnly`: optional (`true` or `false`). A read-only agent may list only `Read`,
  `Grep`, `Glob`, `StructuredOutput` and the browser tools in `PAGE_TOOLS` (`src/page.ts`) (a scoped form such as `Read(src/**)` is
  fine). `StructuredOutput` is how a schema-checked answer comes back: it reads and
  writes nothing, and a toolset without it makes Claude Code ignore `--json-schema`
  and still report `success`. Anything else
  is refused, because a list of "forbidden tools" always misses one (`PowerShell`,
  `Monitor`, `Agent`, every other `mcp__` tool, tools added later). An agent that needs
  more is `readOnly: false`, or the allowlist in `src/agents.ts` is widened in a
  reviewed change to the template.

Rules the loader enforces (`node factory/bin/agent.ts check`):

- There is no `model:` line. The model is `config.json` `models[role]`, a tier name
  (`strong`, `standard`, `fast`, or one you add under `tiers`), resolved to a Claude
  Code model alias in `src/agents.ts`.
- `tools` is required. A `readOnly` agent may list only `Read`, `Grep`, `Glob`, `StructuredOutput` and `PAGE_TOOLS`. A reviewer that lists
  any of those gets the branch's running app to look at (`docs/reviewers.md`, "The running page").
- Unknown or duplicate frontmatter keys are errors, so a typo cannot silently
  drop a restriction.

Edit agents in the template, never in a project: `bin/install` replaces this
directory, and `factory.lock.json` records a hash per file so a local edit shows
up as drift. Print what would be launched with `node factory/bin/agent.ts json <name>`.

## Project addenda

A project adds its own rules to a pinned agent in `factory/addenda/<agent>.addendum.md`: plain Markdown, no
frontmatter, appended to that agent's prompt under a `Project addendum` heading. It adds to the pinned
rules and never relaxes them. The one most projects want is `approver.addendum.md`, the changes
this project never wants merged without a person:

```
Also always ESCALATE a change that:

- alters the booking calendar or its opening hours;
- edits the terms and conditions page.
```

The files are the project's own, and so is `addenda.lock.json` beside them, which records a hash of each.
`bin/install` and `bin/setup` never write an addendum, only that record. After changing one, run
`node factory/bin/agent.ts pin` and commit the record with it, not `factory.lock.json`, which pins only what was shipped;
until then `node factory/bin/doctor.ts` and `agent.ts check` fail. A file that would add nothing is an error
and stops the run: a name that is not `<agent>.addendum.md`, an agent that does not exist, or no text (a
`README.md` there is ignored). The intake suite scores the pinned
intake prompt alone. A run reads the addenda of the main checkout, like the agents, so a job's
branch cannot change the rules it is judged by.

This file is documentation; only `*.agent.md` files are agents.
