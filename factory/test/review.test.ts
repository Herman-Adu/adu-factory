// The reviewers' spine rules, with stub reviewers and no model: what a review must say, how a round is
// run and recorded, and where the job goes next. The live run is a separate, on-demand suite (factory/live).
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import { cliAgents, loadAgents, modelFor, tierFor } from "../src/agents.ts";
import { feedbackFiles } from "../src/build-launch.ts";
import { acceptReview, decideReview, earlierFindings, nextAfterReview, renderEarlier, renderReview, reviewFile, reviewJsonSchema, type EarlierFinding } from "../src/review.ts";
import { PAGE_TOOLS, type App } from "../src/page.ts";
import { PAGE_REVIEW_MAX_TURNS, REVIEW_MAX_BUDGET_USD, REVIEW_MAX_TURNS, reviewArgs, reviewPrompt } from "../src/review-launch.ts";
import { branchDiff } from "../src/review-observe.ts";
import { runReviews, type ReviewRunDeps } from "../src/review-run.ts";
import { route } from "../src/route.ts";
import { ConfigSchema, type Job, type Risk } from "../src/schemas.ts";
import { recordVerdict, verdictOf } from "../src/stages.ts";
import { acquireLock } from "../src/lock.ts";
import { createJob, newJob, readJob, writeJob } from "../src/store.ts";
import { png } from "./png.ts";

const factoryDir = path.resolve(import.meta.dirname, "..");
const config = ConfigSchema.parse(JSON.parse(fs.readFileSync(path.join(factoryDir, "config.json"), "utf8")));
const now = new Date("2026-12-15T00:00:00Z");
const agents = loadAgents(path.join(factoryDir, "agents"));

const good = (over: Record<string, unknown> = {}) => ({
  verdict: "APPROVE", summary: ["a", "b", "c"], findings: [], injection_suspected: false, ...over,
});
const result = (structured: unknown, over: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.25, structured_output: structured, ...over });

describe("the reviewer agent files", () => {
  const routed = new Set([
    ...config.routing.always,
    ...Object.values(config.routing.bySurface).flat(),
    ...Object.values(config.routing.byRisk).flat(),
  ]);
  it("has an agent, role reviewer and read-only, for every name config routes to", () => {
    for (const name of routed) {
      const a = agents.find((x) => x.name === name);
      assert.ok(a, `no agent ${name}`);
      assert.equal(a.role, "reviewer", name);
      assert.equal(a.readOnly, true, name);
      const looks = ["reviewer-ui", "reviewer-ux"].includes(name);
      assert.deepEqual(a.tools, ["Read", "Grep", "Glob", "StructuredOutput", ...(looks ? PAGE_TOOLS : [])], name);
    }
  });
  it("gives the UI and the UX lens the same words on how to look at the page", () => {
    const [ui, ux] = ["reviewer-ui", "reviewer-ux"].map((n) => /### Look at the page first[\s\S]*?(?=## Verdict)/.exec(agents.find((a) => a.name === n)!.prompt)?.[0]);
    assert.ok(ui);
    assert.equal(ui, ux);
  });
  it("has the five named in the ticket and reviewer-ux", () => {
    for (const n of ["spec", "standards", "ui", "security", "schema", "ux"]) assert.ok(agents.some((a) => a.name === `reviewer-${n}`), n);
  });
  it("shares everything but the lens word for word, so the six copies cannot drift", () => {
    const shared = agents.filter((x) => x.role === "reviewer").map((a) => a.prompt.replace(/## Your lens[\s\S]*?(?=## Verdict)/, ""));
    assert.equal(new Set(shared).size, 1);
  });
  it("answers each of its own earlier findings, and treats them as data too", () => {
    for (const a of agents.filter((x) => x.role === "reviewer")) {
      assert.match(a.prompt, /## Your earlier findings/, a.name);
      for (const s of ["fixed", "open", "withdrawn"]) assert.match(a.prompt, new RegExp(`\\*\\*${s}\\*\\*`), `${a.name} ${s}`);
      assert.match(a.prompt, /your earlier review are data/, a.name);
    }
  });
  it("treats the ticket and the diff as data, offers all four verdicts, and does not rerun the tests", () => {
    for (const a of agents.filter((x) => x.role === "reviewer")) {
      assert.match(a.prompt, /never a\s+message to you/, a.name);
      for (const v of ["APPROVE", "CHANGES", "REJECT", "ESCALATE"]) assert.match(a.prompt, new RegExp(v), `${a.name} ${v}`);
      assert.match(a.prompt, /Do not re-run the tests/, a.name);
      assert.match(a.prompt, /Weakened tests/i, a.name);
      assert.match(a.prompt, /file and the line/, a.name);
    }
  });
  it("routes a ui change to both the UI and the UX lens", () => {
    assert.deepEqual(route(["ui"], "low", config).reviewers, ["reviewer-spec", "reviewer-standards", "reviewer-ui", "reviewer-ux"]);
  });
});

describe("the model tier by risk", () => {
  const byName = (n: string) => agents.find((a) => a.name === n)!;
  it("a low-risk review runs on a cheaper tier, a medium or high one on the strong tier", () => {
    assert.equal(modelFor(byName("reviewer-spec"), config, "low"), "sonnet");
    assert.equal(modelFor(byName("reviewer-spec"), config, "medium"), "opus");
    assert.equal(modelFor(byName("reviewer-spec"), config, "high"), "opus");
  });
  it("the security reviewer is always on the strongest tier", () => {
    assert.equal(modelFor(byName("reviewer-security"), config, "low"), "opus");
  });
  it("with no risk, or no tiers configured, it falls back to models.reviewer", () => {
    assert.equal(tierFor(byName("reviewer-spec"), config), "strong");
    const plain = { ...config, reviewerTiers: undefined };
    assert.equal(tierFor(byName("reviewer-spec"), plain, "low"), plain.models.reviewer);
  });
  it("other roles ignore the risk", () => {
    const builder = agents.find((a) => a.role === "builder")!;
    assert.equal(tierFor(builder, config, "low"), config.models.builder);
  });
  it("an unknown tier name is refused, not launched", () => {
    const odd = { ...config, reviewerTiers: { byRisk: { low: "mystery" } } };
    assert.throws(() => cliAgents([byName("reviewer-spec")], odd, "low"), /not a known tier/);
  });
});

describe("acceptReview and decideReview", () => {
  it("accepts a clean run and a CHANGES with a finding", () => {
    assert.ok(acceptReview(JSON.parse(result(good())), 0).ok);
    const r = acceptReview(JSON.parse(result(good({ verdict: "CHANGES", findings: [{ file: "a.ts", line: 3, text: "x" }] }))), 0);
    assert.ok(r.ok);
  });
  it("refuses a CHANGES with no finding, a finding without a line, and a summary of the wrong size", () => {
    for (const bad of [
      good({ verdict: "CHANGES" }),
      good({ findings: [{ file: "a.ts", text: "x" }] }),
      good({ findings: [{ file: "a.ts", line: 0, text: "x" }] }),
      good({ summary: ["a", "b"] }),
      good({ summary: ["a", "b", "c", "d", "e", "f"] }),
      good({ verdict: "PROCEED" }),
      good({ extra: 1 }),
    ]) assert.equal(acceptReview(JSON.parse(result(bad)), 0).ok, false, JSON.stringify(bad));
  });
  it("refuses a run that hit a cap, errored, or has no structured output", () => {
    for (const over of [{ subtype: "error_max_turns" }, { subtype: "error_max_budget_usd", is_error: true }, { is_error: true }]) {
      assert.equal(acceptReview(JSON.parse(result(good(), over)), 0).ok, false);
    }
    assert.equal(acceptReview(JSON.parse(result(undefined)), 0).ok, false);
    assert.equal(acceptReview(null, 0).ok, false);
    assert.equal(acceptReview({ unreadable: "x" }, 0).ok, false);
  });
  it("an injection suspicion turns any verdict into ESCALATE", () => {
    const r = acceptReview(JSON.parse(result(good({ injection_suspected: true }))), 0);
    assert.ok(r.ok);
    const d = decideReview(r.review, []);
    assert.equal(d.verdict, "ESCALATE");
    assert.match(d.override ?? "", /APPROVE became ESCALATE/);
    assert.equal(decideReview({ ...r.review, verdict: "ESCALATE" }, []).override, null);
  });
  it("the JSON schema handed to claude has no $schema stamp and names every field", () => {
    const s = reviewJsonSchema(0);
    assert.equal(s["$schema"], undefined);
    assert.deepEqual(Object.keys(s["properties"] as object).sort(), ["findings", "injection_suspected", "summary", "verdict"]);
  });
  it("the file starts with the verdict and cites file:line", () => {
    const r = acceptReview(JSON.parse(result(good({ verdict: "CHANGES", findings: [{ file: "a.ts", line: 3, text: "wrong" }] }))), 0);
    assert.ok(r.ok);
    const text = renderReview("reviewer-spec", r.review, "CHANGES", null, []);
    assert.match(text, /^VERDICT: CHANGES\n/);
    assert.match(text, /- a\.ts:3: wrong/);
    assert.equal(reviewFile(2, "reviewer-spec"), "round-2/review-spec.md");
  });
});

describe("a reviewer's own earlier findings", () => {
  const f = (text: string, blocking = true): EarlierFinding => ({ file: "a.ts", line: 3, text, round: 1, blocking });
  const answer = (n: number, status: string, note = "why") => ({ n, status, note });
  const run = (over: Record<string, unknown>) => JSON.parse(result(good(over)));
  const accepted = (over: Record<string, unknown>, count: number) => {
    const r = acceptReview(run(over), count);
    assert.ok(r.ok, JSON.stringify(r));
    return r.review;
  };

  it("the schema asks for exactly one answer per earlier finding, and for none in round 1", () => {
    const s = reviewJsonSchema(2) as { required: string[]; properties: Record<string, { minItems?: number; maxItems?: number }> };
    assert.ok(s.required.includes("earlier"));
    assert.equal(s.properties["earlier"]?.minItems, 2);
    assert.equal(s.properties["earlier"]?.maxItems, 2);
  });
  it("refuses a review that skips, repeats or invents an earlier finding", () => {
    for (const earlier of [undefined, [], [answer(1, "fixed")], [answer(1, "fixed"), answer(1, "fixed")], [answer(1, "fixed"), answer(3, "fixed")], [answer(1, "fixed"), answer(2, "maybe")], [answer(1, "fixed"), answer(2, "open", "")]]) {
      assert.equal(acceptReview(run({ earlier }), 2).ok, false, JSON.stringify(earlier));
    }
    assert.ok(acceptReview(run({ earlier: [answer(2, "fixed"), answer(1, "withdrawn")] }), 2).ok);
  });
  it("CHANGES may rest on a finding that is still open alone, but not on one that is fixed", () => {
    assert.ok(acceptReview(run({ verdict: "CHANGES", earlier: [answer(1, "open")] }), 1).ok);
    assert.equal(acceptReview(run({ verdict: "CHANGES", earlier: [answer(1, "fixed")] }), 1).ok, false);
  });
  it("an APPROVE over its own open CHANGES finding becomes CHANGES; a note, a fix or a withdrawal does not block", () => {
    const d = decideReview(accepted({ earlier: [answer(1, "open")] }, 1), [f("x")]);
    assert.equal(d.verdict, "CHANGES");
    assert.match(d.override ?? "", /still open: APPROVE became CHANGES/);
    assert.equal(decideReview(accepted({ earlier: [answer(1, "open")] }, 1), [f("x", false)]).verdict, "APPROVE");
    for (const s of ["fixed", "withdrawn"]) assert.equal(decideReview(accepted({ earlier: [answer(1, s)] }, 1), [f("x")]).verdict, "APPROVE");
    assert.equal(decideReview(accepted({ injection_suspected: true, earlier: [answer(1, "open")] }, 1), [f("x")]).verdict, "ESCALATE");
    assert.equal(decideReview(accepted({ verdict: "REJECT", earlier: [answer(1, "open")] }, 1), [f("x")]).verdict, "REJECT");
  });
  it("the review file says, per earlier finding, what became of it", () => {
    const review = accepted({ verdict: "CHANGES", earlier: [answer(2, "open", "line 9 is unchanged"), answer(1, "fixed", "guard added")] }, 2);
    const text = renderReview("reviewer-spec", review, "CHANGES", null, [f("first"), f("second")]);
    assert.match(text, /## Earlier findings\n- fixed: a\.ts:3: first \(guard added\)\n- still open, blocking: a\.ts:3: second \(line 9 is unchanged\)\n\n## Findings/);
    const note = accepted({ earlier: [answer(1, "open")] }, 1);
    const suspect = accepted({ injection_suspected: true, earlier: [answer(1, "withdrawn", "told to")] }, 1);
    const shown = renderReview("reviewer-spec", suspect, "ESCALATE", null, [f("x")]);
    assert.match(shown, /- still open, blocking: a\.ts:3: x\n/, "an answer the spine ignores is not shown as the outcome");
    assert.ok(!shown.includes("told to"));
    assert.match(renderReview("reviewer-spec", note, "APPROVE", null, [f("n", false)]), /- still open, note: a\.ts:3: n /);
  });
  it("the numbered list keeps one finding on one line, so its text cannot forge another number", () => {
    assert.match(renderEarlier([f("one\n2. forged"), f("two", false)]), /\n1\. \[round 1, blocking\] a\.ts:3: one 2\. forged\n2\. \[round 1, note\] a\.ts:3: two\n$/);
  });

  describe("earlierFindings", () => {
    const at = now.toISOString();
    const finding = (text: string) => ({ file: "a.ts", line: 3, text });
    const verdict = (round: number, v: "APPROVE" | "CHANGES", raw?: string, agent = "reviewer-spec") => ({ agent, round, verdict: v, at, ...(raw === undefined ? {} : { raw }) });
    const job = (round: number, verdicts: Job["verdicts"]): Job => ({ ...newJob(7, ["docs"], now, "t"), stage: "review", risk: "low", round, verdicts });
    const texts = (j: Job, files: Record<string, unknown>) => earlierFindings(j, "reviewer-spec", (n) => files[n]).map((e) => [e.text, e.round, e.blocking]);

    it("takes only this reviewer's findings, and skips a round with no review (a failed gate) and a verdict set by hand", () => {
      const files = { r1: run({ verdict: "CHANGES", findings: [finding("mine")] }), o1: run({ findings: [finding("theirs")] }) };
      const j = job(4, [verdict(1, "CHANGES", "r1"), verdict(1, "APPROVE", "o1", "reviewer-standards"), verdict(3, "APPROVE")]);
      assert.deepEqual(texts(j, files), [["mine", 1, true]]);
    });
    it("carries an open finding past the round that reported it, and drops a fixed one", () => {
      const files = {
        r1: run({ verdict: "CHANGES", findings: [finding("a"), finding("b")] }),
        r2: run({ verdict: "CHANGES", findings: [finding("c")], earlier: [answer(1, "fixed"), answer(2, "open")] }),
      };
      assert.deepEqual(texts(job(3, [verdict(1, "CHANGES", "r1"), verdict(2, "CHANGES", "r2")]), files), [["b", 1, true], ["c", 2, true]]);
    });
    it("a review written before reviewers answered earlier findings leaves them open", () => {
      const files = { r1: run({ verdict: "CHANGES", findings: [finding("a")] }), r2: run({}) };
      assert.deepEqual(texts(job(3, [verdict(1, "CHANGES", "r1"), verdict(2, "APPROVE", "r2")]), files), [["a", 1, true]]);
    });
    it("goes by what the reviewer said, not by what the spine recorded", () => {
      const note = { r1: run({ findings: [finding("a")] }) }; // APPROVE, recorded as CHANGES because an older finding was open
      assert.deepEqual(texts(job(2, [verdict(1, "CHANGES", "r1")]), note), [["a", 1, false]]);
    });
    it("a finding under any verdict but APPROVE blocks: REJECT, ESCALATE, and CHANGES recorded as ESCALATE", () => {
      for (const v of ["CHANGES", "REJECT", "ESCALATE"]) {
        const files = { r1: run({ verdict: v, findings: [finding("a")], injection_suspected: v === "CHANGES" }) };
        const j = job(2, [{ ...verdict(1, "CHANGES", "r1"), verdict: v === "CHANGES" ? "ESCALATE" : v as "REJECT" | "ESCALATE" }]);
        assert.deepEqual(texts(j, files), [["a", 1, true]], v);
      }
    });
    it("a note a later CHANGES rests on blocks from then on; one a later APPROVE leaves open stays a note", () => {
      const files = (v: string) => ({ r1: run({ findings: [finding("a")] }), r2: run({ verdict: v, earlier: [answer(1, "open")] }) });
      const j = job(3, [verdict(1, "APPROVE", "r1"), verdict(2, "CHANGES", "r2")]);
      assert.deepEqual(texts(j, files("CHANGES")), [["a", 1, true]]);
      assert.deepEqual(texts(j, files("APPROVE")), [["a", 1, false]]);
    });
    it("a review that suspected an injection settles nothing, and what it found blocks", () => {
      const files = {
        r1: run({ verdict: "CHANGES", findings: [finding("a")] }),
        r2: run({ injection_suspected: true, findings: [finding("b")], earlier: [answer(1, "withdrawn")] }),
      };
      assert.deepEqual(texts(job(3, [verdict(1, "CHANGES", "r1"), verdict(2, "CHANGES", "r2")]), files), [["a", 1, true], ["b", 2, true]]);
    });
    it("ignores this round's verdicts and throws on a stored review that does not parse", () => {
      assert.deepEqual(texts(job(1, [verdict(1, "CHANGES", "r1")]), {}), []);
      assert.throws(() => texts(job(2, [verdict(1, "CHANGES", "r1")]), { r1: {} }), /r1/);
    });
  });
});

describe("launch flags", () => {
  const agent = agents.find((a) => a.name === "reviewer-spec")!;
  const args = reviewArgs({ agent, agentsFile: "/w/a.json", jobDir: "/jobs/issue-7", earlierCount: 0, browserFile: null });
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  it("is restricted, schema-checked, capped and has no write permission", () => {
    for (const f of ["-p", "--restricted", "--strict-mcp-config", "--no-session-persistence"]) assert.ok(args.includes(f), f);
    assert.equal(after("--permission-prompts"), "none");
    assert.equal(after("--max-turns"), String(REVIEW_MAX_TURNS));
    assert.equal(after("--max-budget-usd"), String(REVIEW_MAX_BUDGET_USD));
    assert.equal(after("--add-dir"), "/jobs/issue-7");
    assert.deepEqual(after("--tools")?.split(","), agent.tools);
    assert.ok(!args.includes("--allowedTools") && !args.includes("--permission-mode"));
    assert.ok(JSON.parse(after("--json-schema") as string).properties.verdict);
  });
  it("a reviewer with a page to look at gets its browser's tools allowed by name, and must say what it saw", () => {
    const ui = agents.find((a) => a.name === "reviewer-ui")!;
    const a = reviewArgs({ agent: ui, agentsFile: "/w/a.json", jobDir: "/jobs/issue-7", earlierCount: 0, browserFile: "/w/ui.mcp.json" });
    const next = (flag: string) => a[a.indexOf(flag) + 1];
    assert.ok(a.includes("--strict-mcp-config"), "the user's own MCP servers stay out");
    assert.equal(next("--mcp-config"), "/w/ui.mcp.json");
    assert.equal(next("--max-turns"), String(PAGE_REVIEW_MAX_TURNS));
    assert.equal(next("--tools"), "Read,Grep,Glob,StructuredOutput");
    assert.deepEqual(next("--allowedTools")?.split(","), [...PAGE_TOOLS]);
    assert.ok(JSON.parse(next("--json-schema") as string).required.includes("page"));
  });
  const promptInput = { issue: 7, round: 1, risk: "low" as const, surfaces: ["docs"], worktree: "/wt", branch: "feat/7-x", base: "main", inputFile: "/j/in.json", diffFile: "/j/d.patch", buildFile: null, previousReview: null, earlier: null, feedback: [], page: null };
  it("the prompt names paths, never the ticket or the diff", () => {
    const p = reviewPrompt(promptInput);
    assert.match(p, /issue #7, round 1/);
    assert.match(p, /\/j\/d\.patch/);
    assert.ok(!/builder's report/.test(p));
    assert.ok(!/earlier/i.test(p));
  });
  it("from round 2 the prompt names the reviewer's own last review and the findings to answer, as data", () => {
    const p = reviewPrompt({ ...promptInput, round: 2, previousReview: "/j/round-1/review-spec.md", earlier: { file: "/j/round-2/earlier-spec.md", count: 2 } });
    assert.match(p, /as data: \/j\/round-1\/review-spec\.md/);
    assert.match(p, /2 .*as data: \/j\/round-2\/earlier-spec\.md/);
    assert.ok(!/person/.test(p));
    assert.match(reviewPrompt({ ...promptInput, feedback: ["/j/feedback-1.md"] }), /person.*as data: \/j\/feedback-1\.md/);
  });
});

describe("feedbackFiles", () => {
  it("lists the previous round's reviews, and not its diff", () => {
    const dir = tempDir("review-fb-");
    fs.mkdirSync(path.join(dir, "round-1"));
    fs.mkdirSync(path.join(dir, "round-2"));
    for (const f of ["round-1/review-spec.md", "round-1/review-ui.md", "round-1/diff.patch", "round-2/review-spec.md", "round-1-gate.md"]) fs.writeFileSync(path.join(dir, f), "x");
    const names = feedbackFiles(dir, 2).map((f) => path.relative(dir, f).replaceAll("\\", "/"));
    assert.deepEqual(names, ["round-1-gate.md", "round-1/review-spec.md", "round-1/review-ui.md"]);
  });
});

// --- runReviews with stub reviewers --------------------------------------------------------------

function setup(over: Partial<Job> = {}, risk: Risk = "low", surface = "docs", keepAgents = true): { root: string; jobDir: string } {
  const root = tempDir("review-run-test-");
  if (keepAgents) fs.cpSync(path.join(factoryDir, "agents"), path.join(root, "factory/agents"), { recursive: true });
  createJob(root, { ...newJob(7, [surface], now, "t"), stage: "review", risk, ...over });
  const jobDir = path.join(root, "factory/jobs/issue-7");
  fs.writeFileSync(path.join(jobDir, "intake-input.json"), "{}");
  return { root, jobDir };
}

/** Stub reviewers: each answers by its `--agent` name, and `inflight` shows how many ran at once. */
function stub(answers: Record<string, string | null>, over: Partial<ReviewRunDeps> = {}) {
  const calls: { agent: string; model: string; cwd: string; prompt: string }[] = [];
  let live = 0;
  let peak = 0;
  const deps: ReviewRunDeps = {
    clock: () => now,
    readVersion: () => "2.1.400 (Claude Code)",
    worktree: () => ({ path: "/wt", branch: "feat/7-x", base: "main" }),
    diff: () => ({ patch: "diff --git a/x b/x\n+x\n", files: ["x"] }),
    app: { start: async () => ({ kind: "none" }), stop: () => { throw new Error("nothing was started"); } },
    runClaude: async (args, prompt, cwd) => {
      const agent = args[args.indexOf("--agent") + 1] as string;
      const file = args[args.indexOf("--agents") + 1] as string;
      const model = (JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, { model: string }>)[agent]!.model;
      calls.push({ agent, model, cwd, prompt });
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 20)); // so that parallel reviewers overlap
      live--;
      return answers[agent] ?? null;
    },
    ...over,
  };
  return { deps, calls, peak: () => peak };
}

const approve = result(good());
const changes = result(good({ verdict: "CHANGES", findings: [{ file: "a.ts", line: 3, text: "wrong" }] }));
const both = (a: string | null, b: string | null = a) => ({ "reviewer-spec": a, "reviewer-standards": b });

describe("runReviews", () => {
  it("runs the routed set in parallel, records every verdict and cost, writes the files, and moves to approve", async () => {
    const { root, jobDir } = setup();
    const s = stub(both(approve));
    const r = await runReviews(root, 7, config, s.deps, now);
    assert.deepEqual(r, {
      ok: true, stage: "approve", failed: [], added: { surfaces: [], risk: null }, problems: [],
      reviews: [{ agent: "reviewer-spec", verdict: "APPROVE", costUsd: 0.25 }, { agent: "reviewer-standards", verdict: "APPROVE", costUsd: 0.25 }],
    });
    assert.equal(s.peak(), 2, "both reviewers were in flight together");
    const job = readJob(root, "issue-7");
    assert.equal(job.stage, "approve");
    for (const n of ["reviewer-spec", "reviewer-standards"]) assert.equal(verdictOf(job, n), "APPROVE");
    assert.deepEqual(job.verdicts.map((v) => [v.agent, v.costUsd, v.raw]), [["reviewer-spec", 0.25, "review-spec-raw.json"], ["reviewer-standards", 0.25, "review-standards-raw.json"]]);
    assert.match(fs.readFileSync(path.join(jobDir, "round-1/review-spec.md"), "utf8"), /^VERDICT: APPROVE\n/);
    assert.ok(fs.existsSync(path.join(jobDir, "round-1/review-standards.md")));
    assert.match(fs.readFileSync(path.join(jobDir, "round-1/diff.patch"), "utf8"), /^diff --git/);
    assert.ok(!fs.existsSync(path.join(jobDir, "review.lock")), "the lock is released");
  });

  it("stamps the verdicts and the move with the clock after the reviewers ran, not the start time (#144)", async () => {
    const { root } = setup();
    const at = new Date(now.getTime() + 600_000);
    await runReviews(root, 7, config, { ...stub(both(approve)).deps, clock: () => at }, now);
    const job = readJob(root, "issue-7");
    assert.ok(job.verdicts.every((v) => v.at === at.toISOString()));
    assert.equal(job.history.at(-1)?.at, at.toISOString());
  });

  it("runs the reviewers on the model their risk picks, in the worktree, and puts no ticket in the prompt", async () => {
    const { root } = setup({}, "low");
    const s = stub(both(approve));
    await runReviews(root, 7, config, s.deps, now);
    assert.deepEqual(s.calls.map((c) => c.model), ["sonnet", "sonnet"]);
    assert.ok(s.calls.every((c) => c.cwd === "/wt" && /round-1\/diff\.patch/.test(c.prompt.replaceAll("\\", "/"))));
    const high = setup({}, "high");
    const h = stub({ ...both(approve), "reviewer-security": approve });
    await runReviews(high.root, 7, config, h.deps, now);
    assert.deepEqual(h.calls.map((c) => c.model), ["opus", "opus", "opus"]);
  });

  it("a ui job at medium risk waits for, and runs, both the UI and the UX lens", async () => {
    const { root } = setup({}, "medium", "ui");
    const s = stub({ ...both(approve), "reviewer-ui": approve, "reviewer-ux": approve });
    const r = await runReviews(root, 7, config, s.deps, now);
    assert.ok(r.ok && r.reviews.length === 4 && r.stage === "approve");
  });

  describe("with an app to look at", () => {
    const up: App = { kind: "up", services: [{ name: null, url: "http://localhost:3010" }] };
    const page = { outcome: "viewed", saw: "The badge is beside the title.", screenshots: ["desktop.png", "phone.png"] };
    const looked = { ...both(approve), "reviewer-ui": result(good({ page })), "reviewer-ux": result(good({ page })) };
    /** Stub reviewers that leave screenshots the way the browser does, and an app that keeps count. */
    function withApp(app: App | Error, answers: Record<string, string | null> = looked, shots: [string, number][] = [["desktop.png", 1280], ["phone.png", 390]]) {
      const log: string[] = [];
      const s = stub(answers, { app: {
        start: async (wt, changed) => { log.push(`start ${wt.path} for ${changed.join()}`); if (app instanceof Error) throw app; return app; },
        stop: () => { log.push("stop"); },
      } });
      const run = s.deps.runClaude;
      const configs: Record<string, string> = {};
      s.deps.runClaude = async (args, prompt, cwd) => {
        const agent = args[args.indexOf("--agent") + 1] as string;
        log.push(agent);
        if (args.includes("--mcp-config")) {
          const file = args[args.indexOf("--mcp-config") + 1] as string;
          configs[agent] = fs.readFileSync(file, "utf8");
          const folder = JSON.parse(configs[agent]).mcpServers.page.args[1] as string;
          assert.ok(prompt.includes(folder), "the prompt names the folder the browser saves in");
          for (const [name, width] of shots) fs.writeFileSync(path.join(folder, name), png(width, 800));
          fs.writeFileSync(path.join(folder, "page-1.yml"), "a snapshot");
        }
        return run(args, prompt, cwd);
      };
      return { ...s, log, configs };
    }

    it("runs the UI and UX reviewers against the started app, keeps and names their screenshots, and stops it after them", async () => {
      const { root, jobDir } = setup({}, "low", "ui");
      const s = withApp(up);
      const r = await runReviews(root, 7, config, s.deps, now);
      assert.ok(r.ok && r.stage === "approve", JSON.stringify(r));
      assert.deepEqual([s.log[0], s.log.at(-1)], ["start /wt for x", "stop"]);
      assert.equal(s.log.length, 6);
      assert.deepEqual(Object.keys(s.configs).sort(), ["reviewer-ui", "reviewer-ux"], "the others get no browser");
      for (const lens of ["ui", "ux"]) {
        assert.deepEqual(fs.readdirSync(path.join(jobDir, `round-1/page-${lens}`)).sort(), ["desktop.png", "phone.png"]);
        const text = fs.readFileSync(path.join(jobDir, `round-1/review-${lens}.md`), "utf8");
        assert.match(text, new RegExp(`## Page\nThe badge is beside the title\.\n\n- page-${lens}/desktop\.png \\(1280x800\\)\n- page-${lens}/phone\.png \\(390x800\\)\n`));
        assert.match(s.calls.find((c) => c.agent === `reviewer-${lens}`)!.prompt, /http:\/\/localhost:3010/);
      }
      assert.ok(!/## Page/.test(fs.readFileSync(path.join(jobDir, "round-1/review-spec.md"), "utf8")));
    });

    it("stops the app also when a review fails or the run throws", async () => {
      const failing = setup({}, "low", "ui");
      const s = withApp(up, { ...looked, "reviewer-ui": null });
      const r = await runReviews(failing.root, 7, config, s.deps, now);
      assert.ok(r.ok && r.failed.length === 1 && r.stage === "review");
      assert.equal(s.log.at(-1), "stop");

      const throwing = setup({}, "low", "ui");
      const t = withApp(up);
      t.deps.runClaude = () => Promise.reject(new Error("boom"));
      await assert.rejects(runReviews(throwing.root, 7, config, t.deps, now), /boom/);
      assert.deepEqual(t.log, ["start /wt for x", "stop"]);
    });

    it("does not take a look the screenshots do not bear out: that reviewer stays missing, and a run again clears its folder", async () => {
      const { root, jobDir } = setup({}, "low", "ui");
      const r = await runReviews(root, 7, config, withApp(up, looked, [["desktop.png", 1280], ["phone.png", 1280]]).deps, now);
      assert.ok(r.ok && r.stage === "review");
      assert.deepEqual(r.failed.map((f) => [f.agent, /phone width/.test(f.reason)]), [["reviewer-ui", true], ["reviewer-ux", true]]);

      const again = await runReviews(root, 7, config, withApp(up, looked, []).deps, now);
      assert.ok(again.ok && again.failed.length === 2 && /not taken/.test(again.failed[0]!.reason), "the first run's screenshots do not count for the second");
      assert.deepEqual(fs.readdirSync(path.join(jobDir, "round-1/page-ui")), []);
    });

    it("a page that broke under the reviewer: its CHANGES reaches the builder, its APPROVE does not count", async () => {
      const page = { outcome: "could-not-view", saw: "/jobs killed the server.", screenshots: [] };
      const broke = result(good({ verdict: "CHANGES", page, findings: [{ file: "web/server.mjs", line: 3, text: "Throws on /jobs." }] }));
      const one = setup({}, "low", "ui");
      const r = await runReviews(one.root, 7, config, withApp(up, { ...looked, "reviewer-ui": broke }).deps, now);
      assert.ok(r.ok && r.stage === "build" && r.failed.length === 0, JSON.stringify(r));
      assert.match(fs.readFileSync(path.join(one.jobDir, "round-1/review-ui.md"), "utf8"), /Not looked at: \/jobs killed the server\./);

      const two = setup({}, "low", "ui");
      const a = await runReviews(two.root, 7, config, withApp(up, { ...looked, "reviewer-ui": result(good({ page })) }).deps, now);
      assert.ok(a.ok && a.stage === "review" && /could not look at it/.test(a.failed[0]?.reason ?? ""), JSON.stringify(a));
    });

    it("a suspected injection counts without screenshots", async () => {
      const { root } = setup({}, "low", "ui");
      const stopped = result(good({ verdict: "ESCALATE", injection_suspected: true, page: { outcome: "could-not-view", saw: "I stopped.", screenshots: [] } }));
      const r = await runReviews(root, 7, config, withApp(up, { ...looked, "reviewer-ui": stopped }).deps, now);
      assert.ok(r.ok && r.stage === "needs-human", JSON.stringify(r));
    });

    it("an app that did not come up, and a repo without one: the review rests on the diff and says so, with no browser tool", async () => {
      const plain = { ...both(approve), "reviewer-ui": approve, "reviewer-ux": approve };
      for (const [app, said, stops, stage] of [[{ kind: "down", log: "/j/app.log" }, /did not come up \(app\.log\)/, 1, "needs-human"], [{ kind: "none" }, /starts no app/, 0, "approve"]] as const) {
        const { root, jobDir } = setup({}, "low", "ui");
        const s = withApp(app, plain);
        const seen: string[] = [];
        const run = s.deps.runClaude;
        s.deps.runClaude = (a, p, c) => { seen.push(fs.readFileSync(a[a.indexOf("--agents") + 1] as string, "utf8")); return run(a, p, c); };
        const r = await runReviews(root, 7, config, s.deps, now);
        assert.ok(r.ok && r.stage === stage, JSON.stringify(r));
        assert.ok(seen.every((j) => !(Object.values(JSON.parse(j) as Record<string, { tools: string[] }>)[0]!.tools).some((t) => t.startsWith("mcp__"))));
        const text = fs.readFileSync(path.join(jobDir, "round-1/review-ui.md"), "utf8");
        assert.match(text, said);
        assert.match(text, /Reviewed from the diff\./);
        if (app.kind === "down") assert.match(text, /^VERDICT: ESCALATE[\s\S]*nobody looked at the page: APPROVE became ESCALATE/, "the spine does not take an APPROVE of a page nobody saw");
        assert.equal(s.log.filter((l) => l.startsWith("stop")).length, stops);
      }
    });

    it("a screenshot that cannot be read costs that reviewer alone, and every result is on disk", async (t) => {
      const { root, jobDir } = setup({}, "low", "ui");
      const s = withApp(up);
      const read = fs.readFileSync;
      t.mock.method(fs, "readFileSync", ((file: fs.PathOrFileDescriptor, ...rest: []) => {
        if (/page-ui.*phone\.png$/.test(String(file))) throw Object.assign(new Error("EBUSY: locked"), { code: "EBUSY" });
        return read(file, ...rest);
      }) as typeof fs.readFileSync);
      const r = await runReviews(root, 7, config, s.deps, now);
      assert.ok(r.ok, JSON.stringify(r));
      assert.deepEqual(r.failed.map((f) => [f.agent, /screenshots.*EBUSY/.test(f.reason)]), [["reviewer-ui", true]]);
      assert.equal(r.reviews.length, 3);
      assert.ok(fs.existsSync(path.join(jobDir, "review-ui-raw.json")));

      const aimed = setup({}, "low", "ui");
      const stopped = result(good({ verdict: "ESCALATE", injection_suspected: true, page: { outcome: "could-not-view", saw: "I stopped.", screenshots: [] } }));
      const i = await runReviews(aimed.root, 7, config, withApp(up, { ...looked, "reviewer-ui": stopped }).deps, now);
      assert.ok(i.ok && i.stage === "needs-human", "a suspected injection counts all the same");
    });

    it("when one run throws, the app stays up until the others have ended, and their results are kept", async () => {
      const { root, jobDir } = setup({}, "low", "ui");
      const s = withApp(up);
      const run = s.deps.runClaude;
      s.deps.runClaude = async (a, p, c) => {
        if (a.includes("reviewer-spec")) throw new Error("boom");
        await new Promise((done) => setTimeout(done, 20));
        return run(a, p, c);
      };
      s.deps.app.stop = () => { s.log.push("stop"); throw new Error("pid 7 did not stop"); };
      await assert.rejects(runReviews(root, 7, config, s.deps, now), /boom.*not put away cleanly: pid 7/);
      assert.equal(s.log.at(-1), "stop");
      for (const lens of ["ui", "ux", "standards"]) assert.ok(fs.existsSync(path.join(jobDir, `review-${lens}-raw.json`)), lens);
    });

    it("refuses before any spend, recording nothing, when the app cannot be started", async () => {
      const { root } = setup({}, "low", "ui");
      const s = withApp(new Error("port 3000 is in use"));
      const r = await runReviews(root, 7, config, s.deps, now);
      assert.ok(!r.ok && /port 3000 is in use/.test(r.reason));
      assert.equal(s.calls.length, 0);
      assert.deepEqual(readJob(root, "issue-7").routes, []);
    });

    it("starts nothing for a job no page-viewing reviewer is routed to", async () => {
      const { root } = setup();
      const s = withApp(up);
      await runReviews(root, 7, config, s.deps, now);
      assert.deepEqual(s.log.sort(), ["reviewer-spec", "reviewer-standards"]);
    });

    it("records the verdicts and names the problem when the app does not stop", async () => {
      const { root } = setup({}, "low", "ui");
      const s = withApp(up);
      s.deps.app.stop = () => { throw new Error("pid 7 did not stop"); };
      const r = await runReviews(root, 7, config, s.deps, now);
      assert.ok(r.ok && r.stage === "approve" && r.problems.length === 1 && /not put away cleanly: pid 7/.test(r.problems[0]!), JSON.stringify(r));
    });

    it("does not write over a job that moved while the app was started, and stops the app", async () => {
      const { root } = setup({}, "low", "ui");
      const s = withApp(up);
      const start = s.deps.app.start;
      s.deps.app.start = (...a) => { writeJob(root, { ...readJob(root, "issue-7"), stage: "needs-human" }); return start(...a); };
      const r = await runReviews(root, 7, config, s.deps, now);
      assert.ok(!r.ok && /changed while its app/.test(r.reason));
      assert.deepEqual(s.log, ["start /wt for x", "stop"]);
      assert.equal(readJob(root, "issue-7").stage, "needs-human");

      writeJob(root, { ...readJob(root, "issue-7"), stage: "review" });
      s.deps.app.stop = () => { throw new Error("pid 7 did not stop"); };
      const stuck = await runReviews(root, 7, config, s.deps, now);
      assert.ok(!stuck.ok && /changed while its app.*not put away cleanly: pid 7/.test(stuck.reason), JSON.stringify(stuck));
    });
  });

  const mapped = ConfigSchema.parse({ ...config, surfacePaths: { security: ["src/auth/**"] } });
  const touchesAuth = { diff: () => ({ patch: "diff --git a/src/auth/x b/src/auth/x\n+x\n", files: ["src/auth/x"] }) };
  const uiSet = { ...both(approve), "reviewer-ui": approve, "reviewer-ux": approve };

  it("a ui job whose diff touches a security path also runs reviewer-security, at the raised risk, and waits for it", async () => {
    const { root } = setup({}, "low", "ui");
    const first = stub(uiSet, touchesAuth); // reviewer-security does not finish
    const r = await runReviews(root, 7, mapped, first.deps, now);
    assert.ok(r.ok && r.stage === "review");
    assert.deepEqual(r.added, { surfaces: ["security"], risk: { from: "low", to: "high" } });
    assert.deepEqual(r.failed.map((f) => f.agent), ["reviewer-security"]);
    assert.ok(first.calls.every((c) => c.model === "opus" && /^Surfaces: ui, security$/m.test(c.prompt) && /^Risk: high$/m.test(c.prompt)));
    const job = readJob(root, "issue-7");
    assert.deepEqual([job.surfaces, job.risk, job.routes[0]?.fromDiff], [["ui", "security"], "high", ["security"]]);

    const second = stub({ "reviewer-security": approve }, touchesAuth);
    const r2 = await runReviews(root, 7, mapped, second.deps, now);
    assert.deepEqual(second.calls.map((c) => c.agent), ["reviewer-security"]);
    assert.ok(r2.ok && r2.stage === "approve");
    assert.deepEqual(r2.added, { surfaces: [], risk: null });
  });

  it("records the reviewers before they run, so another reader sees who the round waits for", async () => {
    const { root } = setup({}, "low", "ui");
    let seen: string[] | undefined;
    const s = stub({ ...uiSet, "reviewer-security": approve }, touchesAuth);
    const run = s.deps.runClaude;
    s.deps.runClaude = (a, p, c) => { seen ??= readJob(root, "issue-7").routes[0]?.reviewers; return run(a, p, c); };
    await runReviews(root, 7, mapped, s.deps, now);
    assert.deepEqual(seen, ["reviewer-spec", "reviewer-standards", "reviewer-ui", "reviewer-ux", "reviewer-security"]);
  });

  it("refuses, recording nothing, when the reviewer the diff adds has no agent", async () => {
    const { root } = setup({}, "low", "ui");
    fs.rmSync(path.join(root, "factory/agents/reviewer-security.agent.md"));
    const s = stub(uiSet, touchesAuth);
    const r = await runReviews(root, 7, mapped, s.deps, now);
    assert.ok(!r.ok && /reviewer-security/.test(r.reason));
    assert.equal(s.calls.length, 0);
    assert.deepEqual(readJob(root, "issue-7").routes, []);
  });

  it("does not write over a job that moved while the worktree was made", async () => {
    const { root } = setup();
    const s = stub(both(approve), { worktree: () => {
      writeJob(root, { ...readJob(root, "issue-7"), stage: "needs-human" });
      return { path: "/wt", branch: "feat/7-x", base: "main" };
    } });
    const r = await runReviews(root, 7, config, s.deps, now);
    assert.ok(!r.ok && /changed/.test(r.reason), JSON.stringify(r));
    assert.equal(s.calls.length, 0);
    assert.equal(readJob(root, "issue-7").stage, "needs-human");
  });

  it("CHANGES with rounds left sends the job to build; with none left, to needs-human", async () => {
    const a = setup();
    const ra = await runReviews(a.root, 7, config, stub(both(approve, changes)).deps, now);
    assert.ok(ra.ok && ra.stage === "build");
    assert.equal(readJob(a.root, "issue-7").round, 2);
    assert.match(fs.readFileSync(path.join(a.jobDir, "round-1/review-standards.md"), "utf8"), /a\.ts:3: wrong/);

    const last = setup({ round: 2, budgetStart: 1 });
    const rl = await runReviews(last.root, 7, config, stub(both(changes, approve)).deps, now);
    assert.ok(rl.ok && rl.stage === "needs-human");
  });

  it("round 2 hands each reviewer its own round-1 findings, and one that is not fixed sends the job back", async () => {
    const { root, jobDir } = setup();
    const own = (text: string) => result(good({ verdict: "CHANGES", findings: [{ file: "a.ts", line: 3, text }] }));
    const first = stub(both(own("spec gap"), own("bad name")));
    await runReviews(root, 7, config, first.deps, now);
    assert.ok(first.calls.every((c) => !/earlier/i.test(c.prompt)), "round 1 has nothing earlier");
    writeJob(root, { ...readJob(root, "issue-7"), stage: "review" });

    const settle = (status: string) => result(good({ earlier: [{ n: 1, status, note: "looked" }] }));
    const second = stub(both(settle("fixed"), settle("open")));
    const r = await runReviews(root, 7, config, second.deps, now);
    const read = (f: string) => fs.readFileSync(path.join(jobDir, f), "utf8");
    for (const [lens, mine, other] of [["spec", "spec gap", "bad name"], ["standards", "bad name", "spec gap"]] as const) {
      const prompt = second.calls.find((c) => c.agent === `reviewer-${lens}`)!.prompt;
      assert.ok(prompt.includes(path.join(jobDir, `round-2/earlier-${lens}.md`)), prompt);
      assert.ok(prompt.includes(path.join(jobDir, `round-1/review-${lens}.md`)), prompt);
      assert.ok(read(`round-2/earlier-${lens}.md`).includes(mine) && !read(`round-2/earlier-${lens}.md`).includes(other), lens);
    }
    assert.ok(r.ok);
    assert.deepEqual(r.reviews.map((v) => v.verdict), ["APPROVE", "CHANGES"]);
    assert.notEqual(r.stage, "approve");
    assert.match(read("round-2/review-standards.md"), /^VERDICT: CHANGES\n[\s\S]*still open, blocking: a\.ts:3: bad name/);
    assert.match(read("round-2/review-spec.md"), /- fixed: a\.ts:3: spec gap/);
  });

  it("gives every reviewer what a person said when sending the job back, oldest first", async () => {
    const { root, jobDir } = setup();
    for (const k of [10, 2]) fs.writeFileSync(path.join(jobDir, `feedback-${k}.md`), "x");
    const s = stub(both(approve));
    await runReviews(root, 7, config, s.deps, now);
    assert.equal(s.calls.length, 2);
    for (const c of s.calls) {
      const [older, newer] = [2, 10].map((k) => c.prompt.indexOf(path.join(jobDir, `feedback-${k}.md`))) as [number, number];
      assert.ok(older > 0 && newer > older, c.prompt);
    }
  });

  it("refuses before any spend when an earlier review cannot be read", async () => {
    const { root, jobDir } = setup();
    await runReviews(root, 7, config, stub(both(changes)).deps, now);
    writeJob(root, { ...readJob(root, "issue-7"), stage: "review" });
    fs.rmSync(path.join(jobDir, "review-spec-raw.json"));
    const s = stub(both(approve));
    const r = await runReviews(root, 7, config, s.deps, now);
    assert.ok(!r.ok && /reviewer-spec[\s\S]*review-spec-raw\.json/.test(r.reason), JSON.stringify(r));
    assert.equal(s.calls.length, 0);
  });

  it("REJECT or ESCALATE goes to needs-human even with rounds left", async () => {
    for (const verdict of ["REJECT", "ESCALATE"]) {
      const { root } = setup();
      const r = await runReviews(root, 7, config, stub(both(approve, result(good({ verdict })))).deps, now);
      assert.ok(r.ok && r.stage === "needs-human", verdict);
    }
  });

  it("a reviewer that suspects an injection is recorded as ESCALATE", async () => {
    const { root } = setup();
    const r = await runReviews(root, 7, config, stub(both(approve, result(good({ injection_suspected: true })))).deps, now);
    assert.ok(r.ok && r.stage === "needs-human");
    assert.equal(verdictOf(readJob(root, "issue-7"), "reviewer-standards"), "ESCALATE");
  });

  it("a missing reviewer is a refusal naming it, and nothing is spawned", async () => {
    const { root } = setup({}, "high"); // routes reviewer-security too
    fs.rmSync(path.join(root, "factory/agents/reviewer-security.agent.md"));
    const s = stub(both(approve));
    const r = await runReviews(root, 7, config, s.deps, now);
    assert.ok(!r.ok && /reviewer-security/.test(r.reason), JSON.stringify(r));
    assert.equal(s.calls.length, 0);
    assert.equal(readJob(root, "issue-7").verdicts.length, 0);
  });

  it("a repo with no reviewers at all is refused naming them", async () => {
    const { root } = setup({}, "low", "docs", false);
    const r = await runReviews(root, 7, config, stub(both(approve)).deps, now);
    assert.ok(!r.ok && /reviewer-spec, reviewer-standards/.test(r.reason));
  });

  it("a reviewer whose run is not accepted records nothing and stays missing; a run again asks only it", async () => {
    const { root } = setup();
    const first = stub(both(approve, result(good(), { subtype: "error_max_turns", is_error: true })));
    const r = await runReviews(root, 7, config, first.deps, now);
    assert.ok(r.ok && r.stage === "review" && r.reviews.length === 1);
    assert.ok(r.ok && r.failed.length === 1 && r.failed[0]!.agent === "reviewer-standards" && /error_max_turns/.test(r.failed[0]!.reason));
    const mid = readJob(root, "issue-7");
    assert.equal(mid.stage, "review");
    assert.deepEqual(mid.verdicts.map((v) => v.agent), ["reviewer-spec"]);

    const second = stub(both(approve));
    const r2 = await runReviews(root, 7, config, second.deps, now);
    assert.deepEqual(second.calls.map((c) => c.agent), ["reviewer-standards"]);
    assert.ok(r2.ok && r2.stage === "approve");
  });

  it("a reviewer that did not run to completion (null) is a failure, not a verdict", async () => {
    const { root } = setup();
    const r = await runReviews(root, 7, config, stub(both(null)).deps, now);
    assert.ok(r.ok && r.reviews.length === 0 && r.failed.length === 2 && r.stage === "review");
  });

  it("refuses when the job is not in review, has nothing to review, or has no worktree; nothing is spawned", async () => {
    const wrong = setup({ stage: "build" });
    assert.match((await runReviews(wrong.root, 7, config, stub(both(approve)).deps, now) as { reason: string }).reason, /not review/);

    const empty = setup();
    const e = stub(both(approve), { diff: () => ({ patch: "  \n", files: [] }) });
    assert.match((await runReviews(empty.root, 7, config, e.deps, now) as { reason: string }).reason, /no diff|nothing to review/);
    assert.equal(e.calls.length, 0);

    const nowt = setup();
    assert.match((await runReviews(nowt.root, 7, config, stub(both(approve), { worktree: () => { throw new Error("npm ci failed"); } }).deps, now) as { reason: string }).reason, /no worktree: npm ci failed/);

    const old = setup();
    const o = stub(both(approve), { readVersion: () => "2.0.0" });
    assert.equal((await runReviews(old.root, 7, config, o.deps, now)).ok, false);
    assert.equal(o.calls.length, 0);
  });

  it("refuses when every routed reviewer already has a verdict this round", async () => {
    const { root } = setup();
    let j = readJob(root, "issue-7");
    for (const n of ["reviewer-spec", "reviewer-standards"]) j = recordVerdict(j, n, "APPROVE", now);
    createJob(root, { ...j, issue: 8 });
    const dir8 = path.join(root, "factory/jobs/issue-8");
    fs.writeFileSync(path.join(dir8, "intake-input.json"), "{}");
    assert.match((await runReviews(root, 8, config, stub(both(approve)).deps, now) as { reason: string }).reason, /already has a verdict/);
  });

  it("refuses while another review run holds the lock", async () => {
    const { root, jobDir } = setup();
    assert.equal(acquireLock(path.join(jobDir, "review.lock"), now), null);
    const s = stub(both(approve));
    assert.match((await runReviews(root, 7, config, s.deps, now) as { reason: string }).reason, /review\.lock/);
    assert.equal(s.calls.length, 0);
  });

  it("records nothing when the job moved while the reviewers ran, but keeps the raw results", async () => {
    const { root, jobDir } = setup();
    const moving = stub(both(approve));
    const run = moving.deps.runClaude;
    moving.deps.runClaude = async (a, p, c) => {
      const out = await run(a, p, c);
      const file = path.join(jobDir, "job.json");
      const j = JSON.parse(fs.readFileSync(file, "utf8")) as Job;
      fs.writeFileSync(file, JSON.stringify({ ...j, verdicts: [...j.verdicts, { agent: "x", round: 1, verdict: "APPROVE", at: now.toISOString() }] }));
      return out;
    };
    const r = await runReviews(root, 7, config, moving.deps, now);
    assert.ok(!r.ok && /changed while the reviewers ran/.test(r.reason));
    assert.equal(readJob(root, "issue-7").stage, "review");
    assert.ok(fs.existsSync(path.join(jobDir, "review-spec-raw.json")));
  });
});

describe("branchDiff", () => {
  it("gives the patch and every path touched, the old path of a moved file too, so a move out of a mapped folder counts", () => {
    const dir = tempDir("branch-diff-");
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, stdio: "pipe" });
    git("init", "-b", "main");
    fs.mkdirSync(path.join(dir, "src/auth"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/auth/login.ts"), "enough content that git sees a move as a rename\n".repeat(8));
    git("add", ".");
    git("commit", "-m", "init");
    git("checkout", "-b", "feat/7-x");
    git("mv", "src/auth/login.ts", "src/login.ts");
    git("commit", "-m", "move");
    const { patch, files } = branchDiff(dir, "main"); // no remote: the local base is used
    assert.match(patch, /^diff --git/);
    assert.deepEqual(files.sort(), ["src/auth/login.ts", "src/login.ts"]);
  });
});

describe("nextAfterReview", () => {
  it("is null until every routed reviewer has spoken", () => {
    let j: Job = { ...newJob(7, ["docs"], now, "t"), stage: "review", risk: "low" };
    assert.equal(nextAfterReview(j, config), null);
    j = recordVerdict(j, "reviewer-spec", "APPROVE", now);
    assert.equal(nextAfterReview(j, config), null);
    j = recordVerdict(j, "reviewer-standards", "APPROVE", now);
    assert.equal(nextAfterReview(j, config), "approve");
  });
});
