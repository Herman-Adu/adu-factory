// The /factory skill is an orchestrator: it may start jobs and report, never write. These checks are the
// proof that it has no write path of its own: no write tool, and no command but the spine's own.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { installChain } from "../src/chain.ts";

const template = path.resolve(import.meta.dirname, "../..");
const text = fs.readFileSync(path.join(template, "chain/skills/factory/SKILL.md"), "utf8");
const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
const body = text.slice(text.indexOf("\n---\n", 4) + 5);
/** Every command the skill tells the model to run: fenced blocks and inline code that starts with `node`. */
const commands = [...body.matchAll(/```bash\n([\s\S]*?)```|`(node [^`]+)`/g)].flatMap((m) => (m[1] ?? m[2] ?? "").split("\n")).map((l) => l.trim()).filter((l) => l.startsWith("node "));

describe("the factory skill", () => {
  it("is user-invoked and has Bash and Read only: no tool that writes a file", () => {
    assert.match(front, /^name: factory$/m);
    assert.match(front, /^disable-model-invocation: true$/m);
    assert.match(front, /^allowed-tools: Bash, Read$/m);
    assert.doesNotMatch(front, /Write|Edit|NotebookEdit/);
  });

  it("documents /factory run and /factory run <n>", () => {
    assert.match(body, /\/factory run\s/);
    assert.match(body, /\/factory run <n>/);
  });

  it("runs only the spine's own scripts", () => {
    assert.ok(commands.length >= 8, `found ${commands.length} commands`);
    for (const c of commands) assert.match(c, /^node factory\/bin\/(job|gate|worktree)\.ts\b/, c);
  });

  it("changes a job only through job subcommands the spine defines, and never names a write", () => {
    const job = fs.readFileSync(path.join(template, "factory/bin/job.ts"), "utf8");
    for (const c of commands) {
      const sub = /^node factory\/bin\/job\.ts (\S+)/.exec(c)?.[1];
      if (sub !== undefined) assert.ok(job.includes(`case "${sub}"`), `job.ts has no ${sub}`);
      assert.doesNotMatch(c, /\s>>?\s|\||\btee\b|\brm\b|\bsed -i\b|\bmv\b/, c);
    }
    assert.doesNotMatch(body, /edit `?job\.json|write `?job\.json/i);
  });

  it("degrades: a stage with no agent is reported as waiting, not failed", () => {
    assert.match(body, /`wait`:[^]*not a failure/);
  });

  it("is installed with the template", () => {
    const target = fs.mkdtempSync(path.join(os.tmpdir(), "factory-skill-"));
    try {
      const r = installChain(template, target, undefined, null);
      assert.ok(fs.existsSync(path.join(target, ".claude/skills/factory/SKILL.md")));
      assert.ok(".claude/skills/factory/SKILL.md" in r.files);
    } finally {
      fs.rmSync(target, { recursive: true, force: true });
    }
  });
});
