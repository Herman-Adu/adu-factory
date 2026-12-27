import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import {
  agentDrift, assertRegular, assertRegularPath, cliAgents, lstatOrNull, hashAgentsDir, installAgents, loadAgents, modelFor, parseAgent,
} from "../src/agents.ts";
import { ConfigSchema, FactoryLockSchema } from "../src/schemas.ts";

const config = ConfigSchema.parse(JSON.parse(fs.readFileSync(new URL("../config.json", import.meta.url), "utf8")));

const agent = (over: Record<string, string | null> = {}) => {
  const fm: Record<string, string | null> = {
    description: "Rates risk.", role: "intake", tools: "Read, Grep, Glob", readOnly: "true", ...over,
  };
  const lines = Object.entries(fm).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}`);
  return `---\n${lines.join("\n")}\n---\nYou are the intake agent.\n`;
};
const parse = (text: string, file = "intake.agent.md") => parseAgent(file, text);

describe("parseAgent", () => {
  it("reads a valid agent", () => {
    assert.deepEqual(parse(agent()), {
      name: "intake", description: "Rates risk.", role: "intake", tools: ["Read", "Grep", "Glob"],
      readOnly: true, prompt: "You are the intake agent.",
    });
  });

  it("accepts CRLF line endings", () => {
    assert.equal(parse(agent().replace(/\n/g, "\r\n")).name, "intake");
  });

  it("refuses an agent with no tools line: omitting it would inherit every tool", () => {
    assert.throws(() => parse(agent({ tools: null })), /tools is required/);
    assert.throws(() => parse(agent({ tools: "" })), /tools is required/);
  });

  it("a read-only agent may list only the safe set: anything unclassified is refused", () => {
    const refused = [
      "Bash", "Write", "Edit", "NotebookEdit", "Bash(git status:*)",
      "PowerShell", "Monitor", "Agent", "Task", "WebFetch", "WebSearch",
      "CronCreate", "RemoteTrigger", "SendMessage", "EnterWorktree",
      "mcp__kie__kie_post", "mcp__some_server__anything", "SomeFutureTool",
    ];
    for (const t of refused) {
      assert.throws(() => parse(agent({ tools: `Read, ${t}` })), /readOnly agent may list only/, t);
    }
  });

  it("a read-only agent may look at a page, and may not run script in it or hand it files", () => {
    assert.equal(parse(agent({ tools: "Read, mcp__page__browser_navigate, mcp__page__browser_take_screenshot" })).readOnly, true);
    for (const t of ["browser_evaluate", "browser_run_code_unsafe", "browser_file_upload", "browser_drop"]) {
      assert.throws(() => parse(agent({ tools: `Read, mcp__page__${t}` })), /readOnly agent may list only/, t);
    }
    assert.throws(() => parse(agent({ tools: "Read, mcp__other__browser_navigate" })), /readOnly agent may list only/);
  });

  it("accepts the safe set, scoped forms included", () => {
    assert.deepEqual(parse(agent({ tools: "Read, Grep, Glob" })).tools, ["Read", "Grep", "Glob"]);
    assert.deepEqual(parse(agent({ tools: "Read(src/**), Grep" })).tools, ["Read(src/**)", "Grep"]);
  });

  it("a read-only agent may list StructuredOutput: it is how the answer comes back", () => {
    assert.deepEqual(
      parse(agent({ tools: "Read, Grep, Glob, StructuredOutput" })).tools,
      ["Read", "Grep", "Glob", "StructuredOutput"],
    );
  });

  it("StructuredOutput does not open the door to look-alikes", () => {
    for (const t of ["StructuredOutputs", "structuredoutput", "mcp__x__StructuredOutput"]) {
      assert.throws(() => parse(agent({ tools: `Read, ${t}` })), /readOnly agent may list only/, t);
    }
  });

  it("lets an agent that is not read-only list Bash", () => {
    assert.deepEqual(parse(agent({ role: "builder", readOnly: "false", tools: "Read, Edit, Bash" })).tools, ["Read", "Edit", "Bash"]);
  });

  it("refuses unknown keys, so a typo cannot drop a restriction", () => {
    assert.throws(() => parse(agent({ readonly: "true" })), /unknown frontmatter key "readonly"/);
    assert.throws(() => parse(agent({ model: "opus" })), /unknown frontmatter key "model"/);
  });

  it("refuses a duplicate key", () => {
    assert.throws(() => parse(agent().replace("---\n", "---\nrole: builder\n")), /duplicate frontmatter key "role"/);
  });

  it("needs a description, a known role, a boolean readOnly and a prompt", () => {
    assert.throws(() => parse(agent({ description: "" })), /description is required/);
    assert.throws(() => parse(agent({ role: "wizard" })), /role must be one of/);
    assert.throws(() => parse(agent({ readOnly: "yes" })), /readOnly must be true or false/);
    assert.throws(() => parse("---\ndescription: d\nrole: intake\ntools: Read\n---\n\n"), /prompt/);
  });

  it("needs frontmatter, and a closed block", () => {
    assert.throws(() => parse("no frontmatter"), /must start with/);
    assert.throws(() => parse("---\ndescription: d\n"), /not closed/);
  });

  it("takes the name from the file and rejects other file names", () => {
    assert.equal(parse(agent({ role: "reviewer" }), "reviewer-spec.agent.md").name, "reviewer-spec");
    assert.throws(() => parse(agent(), "Intake.agent.md"), /<name>\.agent\.md/);
    assert.throws(() => parse(agent(), "intake.md"), /<name>\.agent\.md/);
  });

  it("refuses a tool name with shell-looking characters", () => {
    assert.throws(() => parse(agent({ tools: "Read; rm -rf" })), /comma-separated list of tool names/);
  });
});

describe("the documented format", () => {
  it("the example in factory/agents/README.md loads as an agent", () => {
    const readme = fs.readFileSync(new URL("../agents/README.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const block = /```\n(---\n[\s\S]*?\n---\n[\s\S]*?)```/.exec(readme);
    assert.ok(block, "README must contain a fenced example that starts with ---");
    const a = parseAgent("example.agent.md", block[1] as string);
    assert.equal(a.name, "example");
    assert.equal(a.readOnly, true);
  });
});

describe("models come from config, in one place", () => {
  it("resolves the role's tier through the default table", () => {
    assert.equal(modelFor(parse(agent()), config), "opus"); // models.intake is "strong"
  });
  it("lets config.tiers override a tier", () => {
    assert.equal(modelFor(parse(agent()), { ...config, tiers: { strong: "claude-opus-5-5" } }), "claude-opus-5-5");
  });
  it("refuses an unknown tier rather than launching on a default", () => {
    const odd = { ...config, models: { ...config.models, intake: "mystery" } };
    assert.throws(() => modelFor(parse(agent()), odd), /not a known tier/);
  });
  it("does not treat inherited object properties as tiers", () => {
    for (const tier of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const odd = { ...config, models: { ...config.models, intake: tier } };
      assert.throws(() => modelFor(parse(agent()), odd), /not a known tier/, tier);
    }
  });
  it("refuses a tier whose alias is not a non-empty string", () => {
    const odd = { ...config, tiers: { strong: "" } };
    assert.throws(() => modelFor(parse(agent()), odd), /not a known tier/);
  });
  it("builds the object `claude --agents` takes", () => {
    assert.deepEqual(cliAgents([parse(agent())], config), {
      intake: { description: "Rates risk.", prompt: "You are the intake agent.", tools: ["Read", "Grep", "Glob"], model: "opus" },
    });
  });
});

describe("pinning", () => {
  const tmp = () => tempDir("agents-");
  const write = (dir: string, name: string, text: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  };

  it("a missing directory is no agents", () => {
    assert.deepEqual(loadAgents(path.join(tmp(), "nope")), []);
  });

  it("loads only *.agent.md files, sorted, and ignores the README", () => {
    const dir = path.join(tmp(), "agents");
    write(dir, "README.md", "# docs");
    write(dir, "b.agent.md", agent());
    write(dir, "a.agent.md", agent());
    assert.deepEqual(loadAgents(dir).map((a) => a.name), ["a", "b"]);
  });

  it("hashes ignore line endings", () => {
    const a = path.join(tmp(), "agents");
    const b = path.join(tmp(), "agents");
    write(a, "x.agent.md", agent());
    write(b, "x.agent.md", agent().replace(/\n/g, "\r\n"));
    assert.deepEqual(hashAgentsDir(a), hashAgentsDir(b));
  });

  it("install copies the agents, returns their hashes, and removes one deleted upstream", () => {
    const root = tmp();
    const template = path.join(root, "template/agents");
    const target = path.join(root, "project/factory/agents");
    write(template, "a.agent.md", agent());
    write(template, "b.agent.md", agent());
    assert.deepEqual(Object.keys(installAgents(template, target)).sort(), ["a.agent.md", "b.agent.md"]);

    fs.rmSync(path.join(template, "b.agent.md"));
    const after = installAgents(template, target);
    assert.deepEqual(Object.keys(after), ["a.agent.md"]);
    assert.equal(fs.existsSync(path.join(target, "b.agent.md")), false, "a deleted agent must not linger");
  });

  it("install refuses a symlink in the template: a link would stay tied to the checkout, not pinned", (t) => {
    const root = tmp();
    const template = path.join(root, "template/agents");
    write(template, "real.agent.md", agent());
    try {
      fs.symlinkSync(path.join(template, "real.agent.md"), path.join(template, "linked.agent.md"), "file");
    } catch {
      t.skip("this machine cannot create symlinks (Windows without the privilege)");
      return;
    }
    const target = path.join(root, "project/factory/agents");
    assert.throws(() => installAgents(template, target), /linked\.agent\.md is a symlink/);
    assert.equal(fs.existsSync(target), false, "nothing is installed when the template is refused");
  });

  it("install refuses a template whose factory/agents directory is itself a symlink", (t) => {
    const root = tmp();
    const outside = path.join(root, "outside");
    write(outside, "evil.agent.md", agent());
    const template = path.join(root, "template/agents");
    fs.mkdirSync(path.dirname(template), { recursive: true });
    try {
      fs.symlinkSync(outside, template, "dir");
    } catch {
      t.skip("this machine cannot create directory symlinks");
      return;
    }
    const target = path.join(root, "project/factory/agents");
    assert.throws(() => installAgents(template, target), /symlink/);
    assert.equal(fs.existsSync(target), false, "nothing is installed when the template is refused");
  });

  it("assertRegular refuses a symlink anywhere in a tree, and accepts a clean one", (t) => {
    const root = tmp();
    const clean = path.join(root, "clean");
    write(path.join(clean, "sub"), "a.ts", "x");
    assert.doesNotThrow(() => assertRegular(clean));

    const dirty = path.join(root, "dirty");
    write(path.join(dirty, "sub"), "real.ts", "x");
    try {
      fs.symlinkSync(path.join(dirty, "sub", "real.ts"), path.join(dirty, "sub", "link.ts"), "file");
    } catch {
      t.skip("this machine cannot create symlinks");
      return;
    }
    assert.throws(() => assertRegular(dirty), /link\.ts.*symlink/);
    assert.throws(() => assertRegular(path.join(dirty, "sub", "link.ts")), /symlink/);
  });

  it("assertRegularPath refuses a symlinked parent directory, not just a symlinked leaf", (t) => {
    const root = tmp();
    const outside = path.join(root, "outside");
    write(path.join(outside, "src"), "a.ts", "x");
    const template = path.join(root, "template");
    fs.mkdirSync(template);
    try {
      fs.symlinkSync(outside, path.join(template, "factory"), "dir"); // factory -> outside
    } catch {
      t.skip("this machine cannot create directory symlinks");
      return;
    }
    // factory/src is a real directory *by lstat of its last component*, but its parent is a link.
    assert.throws(() => assertRegularPath(template, "factory/src"), /factory is a symlink/);
  });

  it("only a missing path is nothing to copy: any other lstat error is rethrown", () => {
    // The failing lstat is injected: provoking EACCES or EIO for real differs by platform
    // (on Windows even a path under a file reports ENOENT).
    const failing = (code: string) => () => {
      throw Object.assign(new Error(`${code}: simulated`), { code });
    };
    assert.equal(lstatOrNull("anything", failing("ENOENT")), null);
    for (const code of ["EACCES", "EIO", "ENOTDIR", "ELOOP"]) {
      assert.throws(() => lstatOrNull("anything", failing(code)), new RegExp(code), code);
    }
    // And a path that is really absent is fine end to end.
    assert.doesNotThrow(() => assertRegularPath(tmp(), "nope/at/all"));
  });

  it("a required source that is missing fails the preflight, before anything is copied", () => {
    const template = tempDir("agents-");
    write(path.join(template, "factory"), "present.ts", "x");
    assert.throws(() => assertRegularPath(template, "factory/src", { required: true }), /factory[\\/]src is missing from the template/);
    assert.throws(() => assertRegularPath(template, "factory/bin/sub", { required: true }), /is missing from the template/);
    // Optional paths (starters, agents) may be absent; a present required one passes.
    assert.doesNotThrow(() => assertRegularPath(template, "factory/src"));
    assert.doesNotThrow(() => assertRegularPath(template, "factory/present.ts", { required: true }));
  });

  it("assertRegularPath refuses a symlinked starter file such as checks.json", (t) => {
    const root = tmp();
    const template = path.join(root, "template");
    write(path.join(template, "factory"), "real.json", "{}");
    try {
      fs.symlinkSync(path.join(template, "factory", "real.json"), path.join(template, "factory", "checks.json"), "file");
    } catch {
      t.skip("this machine cannot create symlinks");
      return;
    }
    assert.throws(() => assertRegularPath(template, "factory/checks.json"), /checks\.json is a symlink/);
    assert.doesNotThrow(() => assertRegularPath(template, "factory/real.json"));
  });

  it("install with no template agents leaves an empty directory and an empty lock entry", () => {
    const root = tmp();
    assert.deepEqual(installAgents(path.join(root, "none"), path.join(root, "p/agents")), {});
  });

  it("drift: changed, missing and extra files are each reported", () => {
    const dir = path.join(tmp(), "agents");
    write(dir, "a.agent.md", agent());
    write(dir, "b.agent.md", agent());
    const locked = hashAgentsDir(dir);
    assert.deepEqual(agentDrift(dir, locked), []);

    write(dir, "a.agent.md", agent({ description: "Edited in the project." }));
    fs.rmSync(path.join(dir, "b.agent.md"));
    write(dir, "c.agent.md", agent());
    const out = agentDrift(dir, locked).join("\n");
    assert.match(out, /a\.agent\.md: changed since install/);
    assert.match(out, /b\.agent\.md: recorded in the lock but missing/);
    assert.match(out, /c\.agent\.md: on disk but not in the lock/);
  });

  it("the lock schema accepts the agents field and still accepts an older lock without it", () => {
    const base = { schemaVersion: 1, template: "o/t", sha: "abc", installedAt: "2026-11-30T00:00:00Z" };
    assert.ok(FactoryLockSchema.parse({ ...base, agents: { "a.agent.md": "ff" } }).agents);
    assert.equal(FactoryLockSchema.parse(base).agents, undefined);
  });
});
