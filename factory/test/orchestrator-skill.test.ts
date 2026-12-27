// The /factory skill is an orchestrator: it may start jobs and report, never write. These checks are the
// proof that it has no write path of its own: no write tool, and no command but the spine's own.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import { FACTORY_ALLOW } from "../src/chain-manifest.mjs";
import { runCommands } from "../src/doctor.ts";
import { installChain } from "./install-chain.ts";

const template = path.resolve(import.meta.dirname, "../..");
const text = fs.readFileSync(path.join(template, "chain/skills/factory/SKILL.md"), "utf8");
const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
const body = text.slice(text.indexOf("\n---\n", 4) + 5);
/** Every command the skill tells the model to run: fenced blocks and inline code that starts with `node`. */
const commands = [...body.matchAll(/```bash\n([\s\S]*?)```|`(node [^`]+)`/g)].flatMap((m) => (m[1] ?? m[2] ?? "").split("\n")).map((l) => l.trim()).filter((l) => l.startsWith("node "));

describe("the factory skill", () => {
  it("is user-invoked, and pre-approves only the spine's scripts and Read: no tool that writes a file", () => {
    assert.match(front, /^name: factory$/m);
    assert.match(front, /^disable-model-invocation: true$/m);
    const tools = /^allowed-tools: (.*)$/m.exec(front)?.[1] ?? "";
    assert.deepEqual(
      tools.split(/,\s*/).sort(),
      ["Bash(node factory/bin/gate.ts:*)", "Bash(node factory/bin/job.ts:*)", "Bash(node scripts/worktree.mjs create:*)", "Bash(node scripts/worktree.mjs name:*)", "Read"],
      "of the worktree engine only `name` and `create`: its other commands merge a PR, waive a review or remove a worktree",
    );
    assert.doesNotMatch(front, /Write|Edit|NotebookEdit/);
  });

  // The skill's grant ends with the turn that invoked it; the settings rules are what the later turns run on (#203).
  it("has everything it pre-approves allowed in the shipped settings too, but Read, which needs no rule in the working directory", () => {
    const tools = /^allowed-tools: (.*)$/m.exec(front)?.[1] ?? "";
    assert.deepEqual(tools.split(/,\s*/).sort(), [...FACTORY_ALLOW, "Read"].sort());
  });

  it("tells run mode to run the commands the doctor checks the project's ask and deny rules against, and no other", () => {
    const runMode = body.slice(0, body.indexOf("## Talk mode"));
    const named = (text: string) => [...new Set([...text.matchAll(/node (factory\/bin\/job\.ts [\w-]+|factory\/bin\/gate\.ts|scripts\/worktree\.mjs [\w-]+)/g)].map((m) => m[1]))].sort();
    const targets = (text: string) => [...new Set([...text.matchAll(/advance (?:<n>|1) ([\w-]+)/g)].map((m) => m[1]))].sort();
    const checked = runCommands(true).join("\n");
    assert.deepEqual(named(runMode), named(checked));
    assert.deepEqual(targets(runMode), targets(checked), "the stages it moves a job to");
  });

  it("has no command line in any fenced block but the spine's scripts (and the usage lines)", () => {
    const fences = [...body.matchAll(/```[a-z]*\n([\s\S]*?)```/g)];
    assert.ok(fences.length >= 2, `found ${fences.length} fenced blocks`);
    for (const f of fences) {
      let words = false; // inside a heredoc: the person's words, data on stdin, not a command
      for (const line of f[1]!.split("\n").map((l) => l.trim()).filter((l) => l !== "")) {
        if (words) { words = line !== "WORDS"; continue; }
        assert.match(line, /^(node (factory\/bin\/(job|gate)\.ts|scripts\/worktree\.mjs (name|create))\b|\/factory (run\b|<anything>))/, `not a spine command: ${line}`);
        words = line.endsWith("<<'WORDS'");
      }
      assert.equal(words, false, "a heredoc is never closed, so the lines after it went unchecked");
    }
  });

  it("names no shell command outside the spine, even in prose", () => {
    const inline = [...body.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!);
    for (const c of inline) assert.doesNotMatch(c, /^(cat|rm|mv|cp|tee|echo|sed|awk|touch|head|tail|git|gh|curl|npm|npx|python|bash|sh|printf)\b/, c);
  });

  it("documents /factory run and /factory run <n>", () => {
    assert.match(body, /\/factory run\s/);
    assert.match(body, /\/factory run <n>/);
  });

  it("documents talk mode: the five cases, and asking when it is not clear", () => {
    const talk = body.slice(body.indexOf("## Talk mode"));
    assert.match(body, /\/factory <anything>/);
    assert.ok(talk.length > 20, "no Talk mode section");
    for (const c of [/A question/, /Feedback on a `needs-human`/, /Rejecting or benching a `needs-info` or `needs-human`/, /An answer to a `needs-info`/, /A new feature/]) assert.match(talk, c);
    assert.match(talk, /not clear, ask/);
  });

  it("gives a person's words to a command only on stdin, in a quoted heredoc, never in its line", () => {
    const stdinCommands = new Set(["feedback", "reject", "answer", "new-issue"]);
    const lines = commands.filter((c) => stdinCommands.has(/^node factory\/bin\/job\.ts (\S+)/.exec(c)?.[1] ?? ""));
    assert.deepEqual(lines.map((c) => /job\.ts (\S+)/.exec(c)![1]).sort(), ["answer", "feedback", "new-issue", "reject"]);
    for (const c of lines) assert.match(c, /^node factory\/bin\/job\.ts (feedback|reject|answer) <n> <<'WORDS'$|^node factory\/bin\/job\.ts new-issue --surface <surface> <<'WORDS'$/, c);
  });

  it("runs only the spine's own scripts", () => {
    assert.ok(commands.length >= 8, `found ${commands.length} commands`);
    for (const c of commands) assert.match(c, /^node (factory\/bin\/(job|gate)\.ts|scripts\/worktree\.mjs (name|create))\b/, c);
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

  // What git ignores is in no diff, so a builder's edit to a copied file must be gone before the gate and the reviews.
  it("has every worktree of a job made with --recopy, by the skill and by the job commands", () => {
    const made = commands.filter((c) => c.startsWith("node scripts/worktree.mjs create"));
    assert.ok(made.length > 0);
    for (const c of made) assert.match(c, / --recopy\b/);
    const job = fs.readFileSync(path.join(template, "factory/bin/job.ts"), "utf8");
    assert.deepEqual([...job.matchAll(/last\("create"[^)]*\)/g)].map((m) => m[0]), ['last("create", branch, "--recopy")']);
  });

  it("reports a verdict only from a line it read: the report command, never the queue or `advance`", () => {
    assert.ok(commands.includes("node factory/bin/job.ts report <n>"), "the skill never runs `report <n>`");
    const reporting = body.slice(body.indexOf("## Reporting"), body.indexOf("## Quiet context"));
    assert.match(reporting, /never infer a verdict/i);
    assert.match(reporting, /not read/);
    assert.doesNotMatch(body, /`advance <n> intake`, then the `intake` step/, "advance and the step must be separate commands");
  });

  it("degrades: a stage with no agent is reported as waiting, not failed", () => {
    assert.match(body, /`wait`:[^]*not a failure/);
  });

  it("is installed with the template", () => {
    const target = tempDir("factory-skill-");
    try {
      const r = installChain(template, target, undefined, null);
      assert.ok(fs.existsSync(path.join(target, ".claude/skills/factory/SKILL.md")));
      assert.ok(".claude/skills/factory/SKILL.md" in r.files);
    } finally {
      fs.rmSync(target, { recursive: true, force: true });
    }
  });
});
