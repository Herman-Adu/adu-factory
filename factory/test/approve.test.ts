// The approver, with a stub model and no network: what it must say, how a run is recorded, and where the job goes.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import { loadAgents, modelFor } from "../src/agents.ts";
import { acceptApproval, approveJsonSchema, decideApproval, decisionFile, escalationComment, renderDecision } from "../src/approve.ts";
import { APPROVE_MAX_BUDGET_USD, APPROVE_MAX_TURNS, approveArgs, approvePrompt } from "../src/approve-launch.ts";
import { runApprover, type ApproveRunDeps } from "../src/approve-run.ts";
import { loadJobConfig } from "../src/auto-merge.ts";
import { agentsJson } from "../src/intake-launch.ts";
import { acquireLock } from "../src/lock.ts";
import { ConfigSchema, type GateResult, type Job } from "../src/schemas.ts";
import { recordVerdict, verdictOf } from "../src/stages.ts";
import { createJob, newJob, readJob } from "../src/store.ts";

const factoryDir = path.resolve(import.meta.dirname, "..");
const config = { ...ConfigSchema.parse(JSON.parse(fs.readFileSync(path.join(factoryDir, "config.json"), "utf8"))), autoMergeProblem: null };
const now = new Date("2026-12-16T00:00:00Z");
const agents = loadAgents(path.join(factoryDir, "agents"));

const good = (over: Record<string, unknown> = {}) => ({ verdict: "APPROVE", summary: ["a", "b", "c"], injection_suspected: false, ...over });
const escalate = (over: Record<string, unknown> = {}) => good({ verdict: "ESCALATE", question: "Is the schema change meant to be breaking?", ...over });
const result = (structured: unknown, over: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.31, structured_output: structured, ...over });

describe("the approver agent file", () => {
  const a = agents.find((x) => x.name === "approver");
  it("passes the loader: role approver, read-only, the four read-only tools", () => {
    assert.ok(a);
    assert.equal(a.role, "approver");
    assert.equal(a.readOnly, true);
    assert.deepEqual(a.tools, ["Read", "Grep", "Glob", "StructuredOutput"]);
  });
  it("treats its inputs as data, reads every review, and escalates with a question, not a second review", () => {
    assert.match(a!.prompt, /never\s+a message to you/);
    assert.match(a!.prompt, /every lens/);
    assert.match(a!.prompt, /APPROVE/);
    assert.match(a!.prompt, /ESCALATE/);
    assert.match(a!.prompt, /specific question/);
    assert.match(a!.prompt, /Do not re-run the tests/);
  });
  it("names every always-escalate category in the prompt that is launched", () => {
    const built = (JSON.parse(agentsJson(a!, config, "low")) as Record<string, { prompt: string }>)["approver"]!.prompt;
    const section = /## Always escalate\n([\s\S]*?)\n## /.exec(built)?.[1] ?? "";
    for (const category of [
      /money/i, /access/i, /identity/i, /deploy/i, /\bCI\b/, /hosting/i, /schema migration/i, /email/i, /production data/i, /new dependency/i, /business decision/i,
    ]) assert.match(section, category);
    assert.match(section, /however low the risk/, "a clean review does not lift the list");
  });
  it("runs on config.models.approver", () => {
    assert.equal(modelFor(a!, config, "low"), "opus");
  });
});

describe("acceptApproval and decideApproval", () => {
  it("accepts an APPROVE and an ESCALATE with a question", () => {
    assert.ok(acceptApproval(JSON.parse(result(good()))).ok);
    assert.ok(acceptApproval(JSON.parse(result(escalate()))).ok);
  });
  it("refuses an ESCALATE with no question, an APPROVE with one, and any other malformed answer", () => {
    for (const bad of [
      good({ verdict: "ESCALATE" }),
      good({ question: "x?" }),
      good({ verdict: "CHANGES" }),
      good({ summary: ["a", "b"] }),
      good({ extra: 1 }),
      good({ injection_suspected: undefined }),
    ]) assert.equal(acceptApproval(JSON.parse(result(bad))).ok, false, JSON.stringify(bad));
  });
  it("refuses a run that hit a cap, errored, or has no structured output", () => {
    for (const over of [{ subtype: "error_max_turns" }, { subtype: "error_max_budget_usd", is_error: true }, { is_error: true }]) {
      assert.equal(acceptApproval(JSON.parse(result(good(), over))).ok, false);
    }
    assert.equal(acceptApproval(JSON.parse(result(undefined))).ok, false);
    assert.equal(acceptApproval(null).ok, false);
    assert.equal(acceptApproval({ unreadable: "x" }).ok, false);
  });
  it("an injection suspicion turns an APPROVE into an ESCALATE with a question", () => {
    const r = acceptApproval(JSON.parse(result(good({ injection_suspected: true }))));
    assert.ok(r.ok);
    const d = decideApproval(r.approval);
    assert.equal(d.verdict, "ESCALATE");
    assert.match(d.override ?? "", /APPROVE became ESCALATE/);
    assert.match(d.question ?? "", /injection/);
    assert.equal(decideApproval({ ...r.approval, verdict: "ESCALATE", question: "q?" }).override, null);
  });
  it("the JSON schema has no $schema stamp and names every field", () => {
    const s = approveJsonSchema();
    assert.equal(s["$schema"], undefined);
    assert.deepEqual(Object.keys(s["properties"] as object).sort(), ["injection_suspected", "question", "summary", "verdict"]);
  });
  it("decision.md starts with the verdict and carries the question; the comment names the ways out", () => {
    const r = acceptApproval(JSON.parse(result(escalate())));
    assert.ok(r.ok);
    const d = decideApproval(r.approval);
    assert.match(renderDecision(r.approval, d), /^VERDICT: ESCALATE\n[\s\S]*## Question for a person[\s\S]*breaking/);
    assert.equal(decisionFile(2), "round-2/decision.md");
    assert.match(escalationComment(d, 7), /breaking[\s\S]*job feedback 7[\s\S]*job reject 7/);
  });
});

describe("launch flags", () => {
  const agent = agents.find((a) => a.name === "approver")!;
  const args = approveArgs({ agent, agentsFile: "/w/a.json", jobDir: "/jobs/issue-7" });
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  it("is restricted, schema-checked, capped and has no write permission", () => {
    for (const f of ["-p", "--restricted", "--strict-mcp-config", "--no-session-persistence"]) assert.ok(args.includes(f), f);
    assert.equal(after("--permission-prompts"), "none");
    assert.equal(after("--max-turns"), String(APPROVE_MAX_TURNS));
    assert.equal(after("--max-budget-usd"), String(APPROVE_MAX_BUDGET_USD));
    assert.deepEqual(after("--tools")?.split(","), agent.tools);
    assert.ok(!args.includes("--allowedTools") && !args.includes("--permission-mode"));
    assert.ok(JSON.parse(after("--json-schema") as string).properties.verdict);
  });
  it("the prompt names every file it must read, and never their text", () => {
    const p = approvePrompt({
      issue: 7, round: 1, risk: "low", surfaces: ["docs"], worktree: "/wt", branch: "feat/7-x", base: "main",
      inputFile: "/j/in.json", gateFile: "/j/round-1/gate.md", diffFile: "/j/round-1/diff.patch", buildFile: "/j/build.md", reviewFiles: ["/j/round-1/review-spec.md", "/j/round-1/review-standards.md"], feedback: ["/j/feedback-1.md"],
    });
    for (const f of ["in.json", "gate.md", "diff.patch", "build.md", "review-spec.md", "review-standards.md", "feedback-1.md"]) assert.match(p, new RegExp(f.replace(".", "\\.")));
  });
});

// --- runApprover with a stub approver -----------------------------------------------------------

const passedGate = (round = 1): GateResult => ({ round, phase: "pre-review", passed: true, at: now.toISOString(), protectedViolations: [], results: [] });

function setup(over: Partial<Job> = {}, opts: { reviews?: boolean; diff?: boolean; keepAgents?: boolean } = {}): { root: string; jobDir: string } {
  const root = tempDir("approve-run-test-");
  if (opts.keepAgents !== false) fs.cpSync(path.join(factoryDir, "agents"), path.join(root, "factory/agents"), { recursive: true });
  createJob(root, { ...newJob(7, ["docs"], now, "t"), stage: "approve", risk: "low", pr: 12, gate: passedGate(), ...over });
  const jobDir = path.join(root, "factory/jobs/issue-7");
  fs.writeFileSync(path.join(jobDir, "intake-input.json"), "{}");
  fs.writeFileSync(path.join(jobDir, "build.md"), "STATUS: READY\n");
  if (opts.reviews !== false) {
    fs.mkdirSync(path.join(jobDir, "round-1"));
    for (const l of ["spec", "standards"]) fs.writeFileSync(path.join(jobDir, `round-1/review-${l}.md`), "VERDICT: APPROVE\n");
    if (opts.diff !== false) fs.writeFileSync(path.join(jobDir, "round-1/diff.patch"), "diff --git a/x b/x\n");
  }
  return { root, jobDir };
}

function stub(answer: string | null, over: Partial<ApproveRunDeps> = {}) {
  const calls: { args: string[]; prompt: string; cwd: string }[] = [];
  const github: string[] = [];
  const deps: ApproveRunDeps = {
    clock: () => now,
    readVersion: () => "2.1.400 (Claude Code)",
    worktree: () => ({ path: "/wt", branch: "feat/7-x", base: "main" }),
    runClaude: (args, prompt, cwd) => { calls.push({ args, prompt, cwd }); return answer; },
    markReady: (pr) => { github.push(`ready ${pr}`); },
    postComment: (pr, body) => { github.push(`comment ${pr}: ${body}`); },
    ...over,
  };
  return { deps, calls, github };
}

describe("runApprover", () => {
  it("APPROVE with autoMerge off records verdict and cost, writes decision.md, leaves the job in approve and the PR ready", () => {
    const { root, jobDir } = setup();
    const s = stub(result(good()));
    const r = runApprover(root, 7, { ...config, autoMerge: false }, s.deps, now);
    assert.deepEqual(r, { ok: true, verdict: "APPROVE", stage: "approve", costUsd: 0.31, problems: [] });
    const job = readJob(root, "issue-7");
    assert.equal(verdictOf(job, "approver"), "APPROVE");
    assert.deepEqual(job.verdicts.map((v) => [v.agent, v.costUsd, v.raw]), [["approver", 0.31, "approve-raw.json"]]);
    assert.match(fs.readFileSync(path.join(jobDir, "round-1/decision.md"), "utf8"), /^VERDICT: APPROVE\n/);
    assert.deepEqual(s.github, ["ready 12"]);
    assert.equal(s.calls[0]!.cwd, "/wt");
    assert.ok(s.calls[0]!.prompt.includes(path.join(jobDir, "round-1/diff.patch")), "the approver is given the diff the reviewers read");
    assert.ok(!fs.existsSync(path.join(jobDir, "approve.lock")), "the lock is released");
  });

  it("launches the approver with the project's addendum on its prompt", () => {
    const { root } = setup();
    fs.mkdirSync(path.join(root, "factory/addenda"));
    fs.writeFileSync(path.join(root, "factory/addenda/approver.addendum.md"), "- Any change to the booking calendar.\n");
    let launched = "";
    const s = stub(null, { runClaude: (args) => { launched = fs.readFileSync(args[args.indexOf("--agents") + 1] as string, "utf8"); return null; } });
    runApprover(root, 7, config, s.deps, now);
    const prompt = JSON.parse(launched).approver.prompt as string;
    assert.match(prompt, /## Always escalate/);
    assert.match(prompt, /booking calendar\.$/);
  });

  it("gives the approver what a person said, so an accepted change is not escalated for ever", () => {
    const { root, jobDir } = setup();
    fs.writeFileSync(path.join(jobDir, "feedback-1.md"), "# Feedback 1\n\nThe new dependency is fine.\n");
    const s = stub(result(good()));
    runApprover(root, 7, config, s.deps, now);
    assert.ok(s.calls[0]!.prompt.includes(path.join(jobDir, "feedback-1.md")));
    const agent = agents.find((a) => a.name === "approver")!.prompt;
    assert.match(agent, /`feedback-<k>\.md`[^.]* accepts/, "and the agent is told what an acceptance settles");
  });

  it("stamps the verdict with the clock after the agent ran, not the start time (#144)", () => {
    const { root } = setup();
    const at = new Date(now.getTime() + 600_000);
    runApprover(root, 7, { ...config, autoMerge: false }, { ...stub(result(good())).deps, clock: () => at }, now);
    assert.equal(readJob(root, "issue-7").verdicts.at(-1)?.at, at.toISOString());
  });

  it("APPROVE in a repo with no check marked as the tests readies the PR too: a person merges it (#208)", () => {
    const { root } = setup();
    const s = stub(result(good()));
    fs.writeFileSync(path.join(root, "factory/config.json"), JSON.stringify({ ...config, autoMerge: true }));
    fs.writeFileSync(path.join(root, "factory/checks.json"), JSON.stringify({ schemaVersion: 1, checks: [{ name: "test", command: "npm test", timeoutSeconds: 1 }] }));
    const r = runApprover(root, 7, loadJobConfig(root), s.deps, now);
    assert.ok(r.ok && r.stage === "approve");
    assert.deepEqual(s.github, ["ready 12"]);
  });

  it("APPROVE with autoMerge on leaves the PR a draft for `job merge` to ready after its gate", () => {
    const { root } = setup();
    const s = stub(result(good()));
    const r = runApprover(root, 7, { ...config, autoMerge: true }, s.deps, now);
    assert.ok(r.ok && r.stage === "approve" && r.problems.length === 0);
    assert.deepEqual(s.github, []);
  });

  it("ESCALATE moves the job to needs-human, marks the PR ready and posts the question on it", () => {
    const { root, jobDir } = setup();
    const s = stub(result(escalate()));
    const r = runApprover(root, 7, config, s.deps, now);
    assert.ok(r.ok && r.verdict === "ESCALATE" && r.stage === "needs-human" && r.problems.length === 0);
    assert.equal(readJob(root, "issue-7").stage, "needs-human");
    assert.equal(s.github[0], "ready 12");
    assert.match(s.github[1]!, /^comment 12: .*Is the schema change meant to be breaking\?/s);
    assert.match(fs.readFileSync(path.join(jobDir, "round-1/decision.md"), "utf8"), /Question for a person/);
  });

  it("an approver that suspects an injection is recorded as ESCALATE", () => {
    const { root } = setup();
    const r = runApprover(root, 7, config, stub(result(good({ injection_suspected: true }))).deps, now);
    assert.ok(r.ok && r.verdict === "ESCALATE" && r.stage === "needs-human");
  });

  it("a GitHub failure after the verdict is reported, never undoes it", () => {
    const { root } = setup();
    const s = stub(result(escalate()), { markReady: () => { throw new Error("403"); }, postComment: () => { throw new Error("502"); } });
    const r = runApprover(root, 7, config, s.deps, now);
    assert.ok(r.ok && r.stage === "needs-human" && r.problems.length === 2);
    assert.match(r.problems[0]!, /could not mark PR #12 ready: 403/);
    assert.equal(readJob(root, "issue-7").stage, "needs-human");
  });

  it("a run that is not accepted records nothing and leaves the job in approve", () => {
    for (const answer of [null, result(good(), { subtype: "error_max_turns", is_error: true }), result(escalate({ question: undefined }))]) {
      const { root } = setup();
      const r = runApprover(root, 7, config, stub(answer).deps, now);
      assert.equal(r.ok, false);
      const job = readJob(root, "issue-7");
      assert.equal(job.stage, "approve");
      assert.equal(job.verdicts.length, 0);
    }
  });

  it("refuses, spawning nothing, when the job is not in approve, has no passing gate, lacks a review or a worktree, or already has a verdict", () => {
    const cases: [string, ReturnType<typeof setup>, Partial<ApproveRunDeps>, RegExp][] = [
      ["stage", setup({ stage: "review" }), {}, /not approve/],
      ["no risk", setup({ risk: null }), {}, /no risk/],
      ["gate failed", setup({ gate: { ...passedGate(), passed: false } }), {}, /no passing gate/],
      ["gate of another round", setup({ gate: passedGate(5) }), {}, /no passing gate/],
      ["a review is missing", setup({}, { reviews: false }), {}, /missing review files: round-1\/review-spec\.md, round-1\/review-standards\.md/],
      ["the reviewed diff is missing", setup({}, { diff: false }), {}, /missing round-1\/diff\.patch/],
      ["no worktree", setup(), { worktree: () => { throw new Error("npm ci failed"); } }, /no worktree: npm ci failed/],
      ["old claude", setup(), { readVersion: () => "2.0.0" }, /./],
      ["no agent", setup({}, { keepAgents: false }), {}, /no approver agent/],
    ];
    for (const [name, { root }, over, why] of cases) {
      const s = stub(result(good()), over);
      const r = runApprover(root, 7, config, s.deps, now);
      assert.ok(!r.ok && why.test(r.reason), `${name}: ${JSON.stringify(r)}`);
      assert.equal(s.calls.length, 0, name);
    }
    const decided = setup();
    const j = recordVerdict(readJob(decided.root, "issue-7"), "approver", "APPROVE", now);
    fs.writeFileSync(path.join(decided.jobDir, "job.json"), JSON.stringify(j));
    assert.match((runApprover(decided.root, 7, config, stub(result(good())).deps, now) as { reason: string }).reason, /already gave a verdict/);
  });

  it("refuses to run without the review of a reviewer the diff added, and reads it once it is there", () => {
    const { root, jobDir } = setup({
      surfaces: ["docs", "security"], risk: "high",
      routes: [{ round: 1, reviewers: ["reviewer-spec", "reviewer-standards", "reviewer-security"], fromDiff: ["security"] }],
    });
    const s = stub(result(good()));
    const r = runApprover(root, 7, config, s.deps, now);
    assert.ok(!r.ok && r.reason === "missing review files: round-1/review-security.md", JSON.stringify(r));
    assert.equal(s.calls.length, 0);
    fs.writeFileSync(path.join(jobDir, "round-1/review-security.md"), "VERDICT: APPROVE\n");
    assert.ok(runApprover(root, 7, config, s.deps, now).ok);
    assert.ok(s.calls[0]!.prompt.includes(path.join(jobDir, "round-1/review-security.md")));
    assert.match(s.calls[0]!.prompt, /^Surfaces: docs, security$/m);
  });

  it("refuses while another approval holds the lock", () => {
    const { root, jobDir } = setup();
    assert.equal(acquireLock(path.join(jobDir, "approve.lock"), now), null);
    const s = stub(result(good()));
    assert.match((runApprover(root, 7, config, s.deps, now) as { reason: string }).reason, /approve\.lock/);
    assert.equal(s.calls.length, 0);
  });

  it("records nothing when the job moved while the approver ran", () => {
    const { root, jobDir } = setup();
    const s = stub(result(good()));
    const run = s.deps.runClaude;
    s.deps.runClaude = (a, p, c) => {
      const out = run(a, p, c);
      const file = path.join(jobDir, "job.json");
      const j = JSON.parse(fs.readFileSync(file, "utf8")) as Job;
      fs.writeFileSync(file, JSON.stringify({ ...j, verdicts: [...j.verdicts, { agent: "x", round: 1, verdict: "APPROVE", at: now.toISOString() }] }));
      return out;
    };
    const r = runApprover(root, 7, config, s.deps, now);
    assert.ok(!r.ok && /changed while the approver ran/.test(r.reason));
    assert.ok(fs.existsSync(path.join(jobDir, "approve-raw.json")), "the money was spent: the evidence is kept");
  });
});
