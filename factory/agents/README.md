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
  `Grep`, `Glob` and `StructuredOutput` (a scoped form such as `Read(src/**)` is
  fine). `StructuredOutput` is how a schema-checked answer comes back: it reads and
  writes nothing, and a toolset without it makes Claude Code ignore `--json-schema`
  and still report `success`. Anything else
  is refused, because a list of "forbidden tools" always misses one (`PowerShell`,
  `Monitor`, `Agent`, every `mcp__` tool, tools added later). An agent that needs
  more is `readOnly: false`, or the allowlist in `src/agents.ts` is widened in a
  reviewed change to the template.

Rules the loader enforces (`node factory/bin/agent.ts check`):

- There is no `model:` line. The model is `config.json` `models[role]`, a tier name
  (`strong`, `standard`, `fast`, or one you add under `tiers`), resolved to a Claude
  Code model alias in `src/agents.ts`.
- `tools` is required. A `readOnly` agent may list only `Read`, `Grep`, `Glob` and `StructuredOutput`.
- Unknown or duplicate frontmatter keys are errors, so a typo cannot silently
  drop a restriction.

Edit agents in the template, never in a project: `bin/install` replaces this
directory, and `factory.lock.json` records a hash per file so a local edit shows
up as drift. Print what would be launched with `node factory/bin/agent.ts json <name>`.

This file is documentation; only `*.agent.md` files are agents.
