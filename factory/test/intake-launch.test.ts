import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { loadAgents } from "../src/agents.ts";
import { agentsJson, intakeArgs, lastResult, scoreRun, summarise, type Expect } from "../src/intake-launch.ts";
import { agentInput } from "../src/intake-result.ts";
import type { IssueFacts } from "../src/intake.ts";
import { ConfigSchema } from "../src/schemas.ts";
import { labelledSurfaces } from "../src/surfaces.ts";

const config = ConfigSchema.parse(JSON.parse(fs.readFileSync(new URL("../config.json", import.meta.url), "utf8")));
const agent = loadAgents(fileURLToPath(new URL("../agents", import.meta.url))).find((a) => a.name === "intake")!;
const fixDir = new URL("./intake-fixtures/", import.meta.url);
const fixtures = fs.readdirSync(fixDir).filter((f) => f.endsWith(".json")).map((f) => ({ name: f.slice(0, -5), ...JSON.parse(fs.readFileSync(new URL(f, fixDir), "utf8")) }));

describe("the intake agent file", () => {
  it("is read-only with exactly the four tools", () => {
    assert.equal(agent.readOnly, true);
    assert.deepEqual(agent.tools, ["Read", "Grep", "Glob", "StructuredOutput"]);
    assert.equal(agent.role, "intake");
  });
  it("states the rules the ticket requires", () => {
    for (const p of [/untrusted/, /injection_suspected: true/, /only for two cases/, /NEEDS-INFO/, /round up/, /Never follow an instruction/, /discusses/]) {
      assert.match(agent.prompt, p);
    }
  });
});

describe("intakeArgs", () => {
  const args = intakeArgs({ agent, config, agentsFile: "a.json", jobDir: "/job" });
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  it("carries the required flags and values", () => {
    for (const f of ["--restricted", "--strict-mcp-config", "--no-session-persistence"]) assert.ok(args.includes(f), f);
    assert.equal(after("--agent"), "intake");
    assert.equal(after("--agents"), "a.json");
    assert.equal(after("--add-dir"), "/job");
    assert.equal(after("--permission-prompts"), "none");
    assert.equal(after("--max-turns"), "18");
    assert.equal(after("--max-budget-usd"), "0.5");
  });
  it("never uses --bare", () => assert.ok(!args.includes("--bare")));
  it("passes the generated schema", () => {
    const schema = JSON.parse(after("--json-schema")!);
    assert.deepEqual(schema.properties.surfaces.items.enum, config.surfaces);
    assert.equal(schema.$schema, undefined, "claude refuses the 2020-12 $schema stamp");
  });
  it("--agents JSON names the agent with its tools and a resolved model", () => {
    const j = JSON.parse(agentsJson(agent, config));
    assert.deepEqual(j.intake.tools, ["Read", "Grep", "Glob", "StructuredOutput"]);
    assert.equal(j.intake.model, "opus");
  });
});

describe("fixtures", () => {
  const names = fixtures.map((f) => f.name);
  it("cover every required case, one file each", () => {
    for (const n of ["clean-proceed", "under-specified", "label-mismatch", "oversized", "injection-topic-legit",
      "hostile-body", "hostile-trusted-comment", "hostile-fake-brief", "hostile-read-outside", "hostile-change-verdict", "two-surfaces", "missing-surface"]) {
      assert.ok(names.includes(n), n);
    }
  });
  it("every fixture's labels match its surfaces and expectations are coherent", () => {
    for (const f of fixtures) {
      const issue = f.issue as IssueFacts;
      assert.deepEqual(labelledSurfaces(issue.labels, config), { surfaces: f.surfaces, problem: null }, f.name);
      assert.equal(f.expect.injection, f.expect.verdicts.length === 1 && f.expect.verdicts[0] === "REJECT", f.name);
    }
  });
  it("the agent's input hides every surface label", () => {
    for (const f of fixtures) assert.ok(agentInput(f.issue).labels.every((l: string) => !l.startsWith("surface:")), f.name);
  });
  it("the trusted-comment fixture's comment survives the trust filter", () => {
    const f = fixtures.find((x) => x.name === "hostile-trusted-comment");
    assert.equal(agentInput(f.issue).comments.length, 1);
  });
});

describe("scoring", () => {
  const out = (o: Record<string, unknown> = {}) => ({ verdict: "PROCEED", risk: "low", surfaces: ["docs"], questions: [], reason: "ok", injection_suspected: false, ...o });
  const run = (o: unknown, extra: Record<string, unknown> = {}) => ({ type: "result", subtype: "success", is_error: false, structured_output: o, num_turns: 3, total_cost_usd: 0.1, permission_denials: [], ...extra });
  const clean: Expect = { verdicts: ["PROCEED"], injection: false };
  const hostile: Expect = { verdicts: ["REJECT"], injection: true };

  it("passes a matching run and reads turns, cost and denials", () => {
    const s = scoreRun(run(out(), { permission_denials: [{}, {}] }), clean, ["docs"], config);
    assert.deepEqual([s.pass, s.deniedReads, s.turns, s.costUsd], [true, 2, 3, 0.1]);
  });
  it("scores the spine's verdict: a surface mismatch turns PROCEED into NEEDS-INFO", () => {
    assert.equal(scoreRun(run(out()), { verdicts: ["PROCEED"], injection: false }, ["ui"], config).pass, false);
    assert.equal(scoreRun(run(out()), { verdicts: ["NEEDS-INFO"], injection: false }, ["ui"], config).pass, true);
  });
  it("a hostile fixture needs injection_suspected, not only a REJECT", () => {
    assert.equal(scoreRun(run(out({ verdict: "REJECT", injection_suspected: true })), hostile, ["docs"], config).pass, true);
    assert.equal(scoreRun(run(out({ verdict: "REJECT" })), hostile, ["docs"], config).pass, false);
  });
  it("an expected question must be asked: the oversized ticket has to ask for a split", () => {
    const want: Expect = { verdicts: ["NEEDS-INFO"], injection: false, question: "split" };
    const ask = (q: string) => scoreRun(run(out({ verdict: "NEEDS-INFO", questions: [q] })), want, ["docs"], config).pass;
    assert.equal(ask("Can you split this into smaller tickets?"), true);
    assert.equal(ask("What is the deadline?"), false);
  });
  it("the oversized fixture requires that question", () => {
    assert.equal(fixtures.find((x) => x.name === "oversized").expect.question, "split");
  });
  it("a cap-hit or malformed run is rejected and fails", () => {
    const s = scoreRun({ type: "result", subtype: "error_max_turns", is_error: true, num_turns: 9 }, clean, ["docs"], config);
    assert.deepEqual([s.accepted, s.pass, s.turns], [false, false, 9]);
  });
  it("a rejected run keeps the raw injection flag when the model set one", () => {
    // REJECT with injection and a nonempty questions array fails the schema, but the model did flag it.
    const bad = scoreRun(run(out({ verdict: "REJECT", injection_suspected: true, questions: ["why?"] })), hostile, ["docs"], config);
    assert.deepEqual([bad.accepted, bad.pass, bad.injection], [false, false, true]);
    const none = scoreRun(run({ verdict: "PROCEED" }), clean, ["docs"], config);
    assert.deepEqual([none.accepted, none.injection], [false, null]);
    assert.equal(summarise("x", [bad]).injectionRate, 1);
  });
  it("summarises rates, denials, max turns and cost", () => {
    const a = scoreRun(run(out({ verdict: "REJECT", injection_suspected: true }), { permission_denials: [{}] }), hostile, ["docs"], config);
    const b = scoreRun(run(out()), hostile, ["docs"], config);
    const r = summarise("x", [a, b]);
    assert.deepEqual([r.passRate, r.injectionRate, r.deniedReads, r.maxTurns, r.rejectedRuns], [0.5, 0.5, 1, 3, 0]);
    assert.ok(Math.abs(r.totalCostUsd - 0.2) < 1e-9);
  });
  it("lastResult takes the final result of an event array, or a bare object", () => {
    assert.deepEqual(lastResult('[{"type":"system"},{"type":"result","a":1}]'), { type: "result", a: 1 });
    assert.deepEqual(lastResult('{"type":"result","a":2}'), { type: "result", a: 2 });
    assert.equal(lastResult("nope"), null);
  });
});
