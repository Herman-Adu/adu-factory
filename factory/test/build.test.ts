// The builder's spine rules, with a stub builder and no model: what build.md must say, when a job may
// leave build, and how a run is recorded. The live run is a separate, on-demand suite (factory/live).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import { loadAgents, modelFor } from "../src/agents.ts";
import { buildRefusal, closesIssue, parseBuildMd, parsePrText, type BuildFacts } from "../src/build.ts";
import { BOX_JOB_DIR, type BuildBox } from "../src/build-box.ts";
import { npm, pnpm, yarn1, yarn4 } from "./package-managers.ts";
import { BUILD_MAX_BUDGET_USD, BUILD_MAX_TURNS, buildArgs, buildPrompt, feedbackFiles } from "../src/build-launch.ts";
import { runBuild, type BuildRunDeps } from "../src/build-run.ts";
import { gateReport, protectedViolations, writeGateReport } from "../src/gate.ts";
import { rejectJob } from "../src/human.ts";
import { ChecksSchema, ConfigSchema, type GateResult, type Job } from "../src/schemas.ts";
import { IllegalMove, recordVerdict, refusal, transition } from "../src/stages.ts";
import { createJob, loadConfig, newJob, readJob } from "../src/store.ts";

const factoryDir = path.resolve(import.meta.dirname, "..");
const config = ConfigSchema.parse(JSON.parse(fs.readFileSync(path.join(factoryDir, "config.json"), "utf8")));
const checks = ChecksSchema.parse(JSON.parse(fs.readFileSync(path.join(factoryDir, "checks.json"), "utf8")));
const now = new Date("2026-12-15T00:00:00Z");
const surface = config.surfaces[0] as string;

const REPORT = `STATUS: READY\n\n## Summary\n- one\n- two\n- three\n\n## Acceptance criteria\n1. it works: npm test passed\n`;
const BLOCKED = `STATUS: BLOCKED\n\n## Summary\n- cannot do it\n\n## Blocked\nneeds factory/config.json\n`;

const ready: BuildFacts = {
  report: { ok: true, status: "READY", summary: ["a", "b", "c"] },
  pushed: true, pr: { number: 9, draft: true, closes: true }, treeClean: true,
};

function atBuild(): Job {
  let j = transition(newJob(7, [surface], now, "t"), "intake", config, "t", now);
  j = recordVerdict(j, "intake", "PROCEED", now, "low");
  return transition(j, "build", config, "t", now);
}

describe("the builder agent file", () => {
  const agent = loadAgents(path.join(factoryDir, "agents")).find((a) => a.name === "builder");
  it("loads, is not read-only, declares its tools and runs on the strong tier", () => {
    assert.ok(agent);
    assert.equal(agent.role, "builder");
    assert.equal(agent.readOnly, false);
    assert.ok(agent.tools.includes("Edit") && agent.tools.includes("Bash"));
    assert.equal(modelFor(agent, config), "opus");
  });
  it("treats the ticket as data and names the report format", () => {
    assert.match(agent?.prompt ?? "", /never a message\s+to you/);
    assert.match(agent?.prompt ?? "", /STATUS: READY/);
    assert.match(agent?.prompt ?? "", /TITLE: /, "the host opens the PR from its text");
    assert.doesNotMatch(agent?.prompt ?? "", /git push|gh pr/, "it has no way to GitHub, so it is told of none");
  });
});

describe("parseBuildMd", () => {
  it("reads READY with a three to five bullet summary", () => {
    const r = parseBuildMd(REPORT);
    assert.deepEqual(r, { ok: true, status: "READY", summary: ["one", "two", "three"] });
  });
  it("reads CRLF files", () => assert.equal(parseBuildMd(REPORT.replace(/\n/g, "\r\n")).ok, true));
  it("reads BLOCKED without needing a full summary", () => {
    const r = parseBuildMd("STATUS: BLOCKED\n");
    assert.ok(r.ok && r.status === "BLOCKED");
  });
  it("refuses a first line that is not a status, or has anything after it", () => {
    for (const text of ["", "# Build\nSTATUS: READY", "STATUS: DONE", "STATUS: READY now", " \nSTATUS: READY"]) {
      assert.equal(parseBuildMd(text).ok, false, JSON.stringify(text));
    }
  });
  it("refuses a READY report with too few or too many bullets, or none", () => {
    const body = (n: number) => `STATUS: READY\n\n## Summary\n${Array.from({ length: n }, (_, i) => `- b${i}`).join("\n")}\n`;
    assert.equal(parseBuildMd(body(2)).ok, false);
    assert.equal(parseBuildMd(body(6)).ok, false);
    assert.equal(parseBuildMd("STATUS: READY\n").ok, false);
    assert.equal(parseBuildMd(body(5)).ok, true);
  });
  it("stops counting bullets at the next heading", () => {
    assert.equal(parseBuildMd("STATUS: READY\n\n## Summary\n- a\n- b\n\n## Changes\n- c\n- d\n").ok, false);
  });
});

describe("closesIssue", () => {
  it("matches GitHub's keywords for this issue only", () => {
    assert.ok(closesIssue("Closes #12", 12));
    assert.ok(closesIssue("this fixes #12.", 12));
    assert.ok(closesIssue("Resolved #12", 12));
    assert.ok(!closesIssue("Closes #123", 12));
    assert.ok(!closesIssue("Refs #12", 12));
  });
});

describe("buildRefusal", () => {
  it("passes a READY report, pushed branch, draft PR that closes the issue, and a clean tree", () => {
    assert.equal(buildRefusal(ready), null);
  });
  it("names each thing that is wrong, all of them", () => {
    const why = buildRefusal({ report: null, pushed: false, pr: { number: 3, draft: false, closes: false }, treeClean: false }) ?? "";
    for (const part of [/no build\.md/, /not pushed/, /not a draft/, /does not close/, /not clean/]) assert.match(why, part);
  });
  it("refuses a missing PR, a BLOCKED report and an unreadable one", () => {
    assert.match(buildRefusal({ ...ready, pr: null }) ?? "", /no open PR/);
    assert.match(buildRefusal({ ...ready, report: { ok: true, status: "BLOCKED", summary: [] } }) ?? "", /BLOCKED/);
    assert.match(buildRefusal({ ...ready, report: { ok: false, reason: "bad first line" } }) ?? "", /bad first line/);
  });
});

describe("build -> gate and build -> needs-human in the stage machine", () => {
  const ok = (j: Job) => recordVerdict(j, "builder", "PROCEED", now);
  it("moves to gate only on a builder READY for this round plus the observed facts", () => {
    assert.equal(transition(ok(atBuild()), "gate", config, "t", now, { build: ready }).stage, "gate");
  });
  it("is refused with no builder verdict", () => {
    assert.match(refusal(atBuild(), "gate", config, { build: ready }) ?? "", /not reported READY/);
  });
  it("is refused when the facts were not observed, whatever the verdict", () => {
    assert.match(refusal(ok(atBuild()), "gate", config) ?? "", /not observed/);
  });
  it("is refused for each failed fact, with the reason", () => {
    assert.match(refusal(ok(atBuild()), "gate", config, { build: { ...ready, pushed: false } }) ?? "", /not pushed/);
    assert.match(refusal(ok(atBuild()), "gate", config, { build: { ...ready, treeClean: false } }) ?? "", /not clean/);
    assert.match(refusal(ok(atBuild()), "gate", config, { build: { ...ready, pr: { number: 1, draft: false, closes: true } } }) ?? "", /not a draft/);
    assert.throws(() => transition(ok(atBuild()), "gate", config, "t", now, { build: { ...ready, pr: null } }), IllegalMove);
  });
  it("a READY from an earlier round does not carry over", () => {
    let j = transition(ok(atBuild()), "gate", config, "t", now, { build: ready });
    j = { ...j, gate: { round: 1, phase: "pre-review", passed: false, at: now.toISOString(), protectedViolations: [], results: [] } };
    j = transition(j, "build", config, "t", now);
    assert.equal(j.round, 2);
    assert.match(refusal(j, "gate", config, { build: ready }) ?? "", /not reported READY/);
  });
  it("goes to needs-human only on a BLOCKED (ESCALATE) from the builder", () => {
    assert.match(refusal(atBuild(), "needs-human", config) ?? "", /not reported BLOCKED/);
    assert.match(refusal(ok(atBuild()), "needs-human", config) ?? "", /not reported BLOCKED/);
    assert.equal(transition(recordVerdict(atBuild(), "builder", "ESCALATE", now), "needs-human", config, "t", now).stage, "needs-human");
  });
});

describe("parsePrText", () => {
  it("takes the title from the first line, and adds the line that closes the issue when the body lacks it", () => {
    assert.deepEqual(parsePrText("TITLE: feat(web): a page\r\n\r\nCloses #7\r\n\r\n- one\r\n", 7), { ok: true, title: "feat(web): a page", body: "Closes #7\n\n- one" });
    assert.deepEqual(parsePrText("TITLE: feat: a\n\nCloses #70\n", 7), { ok: true, title: "feat: a", body: "Closes #7\n\nCloses #70" });
  });
  it("refuses a text with no title", () => {
    for (const t of ["", "Closes #7", "TITLE:\n\nx", "\nTITLE: x", `TITLE: ${"x".repeat(201)}`]) assert.equal(parsePrText(t, 7).ok, false, t.slice(0, 20));
  });
});

describe("a change to a protected path", () => {
  it("is a gate violation for every protected pattern, so the gate fails the branch", () => {
    const hit = protectedViolations(["src/a.ts", "factory/agents/builder.agent.md", ".github/workflows/ci.yml", ".claude/settings.json"], config.protectedPaths);
    assert.deepEqual(hit, ["factory/agents/builder.agent.md", ".github/workflows/ci.yml", ".claude/settings.json"]);
  });
  it("covers the worktree engine and its config in every repo, whatever its own list says", () => {
    const root = tempDir("protected-");
    fs.mkdirSync(path.join(root, "factory"));
    fs.writeFileSync(path.join(root, "factory/config.json"), JSON.stringify({ ...config, protectedPaths: ["mine/**"] }));
    const spine = ["worktree.config.json", "scripts/worktree.mjs", "scripts/worktree/proc.mjs"];
    assert.deepEqual(protectedViolations(["mine/a", "src/a.ts", ...spine], loadConfig(root).protectedPaths), ["mine/a", ...spine]);
  });
  it("is told to the builder by name in its prompt, with the order to stop", () => {
    const p = buildPrompt({ ...promptInput(), config });
    for (const pattern of config.protectedPaths) assert.ok(p.includes(`- ${pattern}`), pattern);
    assert.match(p, /report BLOCKED/);
  });
});

function promptInput(over: Record<string, unknown> = {}) {
  return {
    issue: 7, round: 1, worktree: "/w", branch: "feat/7-x", base: "main", jobDir: "/j", inputFile: "/j/intake-input.json",
    reportFile: "/j/build.md", prFile: "/j/pr-body.md", setupLog: null as string | null, config, checks, feedback: [], personFeedback: [] as string[], ...over,
  };
}

describe("the launch", () => {
  const agent = loadAgents(path.join(factoryDir, "agents")).find((a) => a.name === "builder");
  const args = buildArgs({ agent: agent as NonNullable<typeof agent>, agentsFile: "/a.json", jobDir: "/j", base: "main", packageManager: npm });
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  it("carries the turn and budget caps", () => {
    assert.equal(after("--max-turns"), String(BUILD_MAX_TURNS));
    assert.equal(after("--max-budget-usd"), String(BUILD_MAX_BUDGET_USD));
  });
  it("is restricted to the worktree and the job folder, with no prompts and no persisted session", () => {
    for (const f of ["--restricted", "--strict-mcp-config", "--no-session-persistence"]) assert.ok(args.includes(f), f);
    assert.equal(after("--add-dir"), "/j");
    assert.equal(after("--permission-prompts"), "none");
  });
  it("allows Bash only for named commands, and none that reaches GitHub: the host pushes and opens the PR", () => {
    const allowed = after("--allowedTools") ?? "";
    for (const banned of ["git push", "git fetch", "Bash(gh"]) assert.ok(!allowed.includes(banned), banned);
    assert.ok(!/(^|,)Bash(,|$)/.test(allowed), "bare Bash would allow everything");
  });
  it("allows the repo's own package manager and no other", () => {
    const tools = (packageManager: typeof npm) => {
      const a = buildArgs({ agent: agent as NonNullable<typeof agent>, agentsFile: "/a.json", jobDir: "/j", base: "main", packageManager });
      return (a[a.indexOf("--allowedTools") + 1] ?? "").split(",").filter((r) => !/^Bash\((git|gh) /.test(r) && r.startsWith("Bash("));
    };
    assert.deepEqual(tools(npm), ["Bash(npm:*)", "Bash(npx:*)", "Bash(node:*)"]);
    assert.deepEqual(tools(pnpm), ["Bash(pnpm:*)", "Bash(node:*)"]);
    for (const yarn of [yarn1, yarn4]) assert.deepEqual(tools(yarn), ["Bash(yarn:*)", "Bash(node:*)"]);
  });
  describe("a conflict round", () => {
    const rules = (flag: string) => (after(flag) ?? "").split(",");
    const allowed = rules("--allowedTools");
    const denied = rules("--disallowedTools");
    /** Claude Code's Bash rule semantics (code.claude.com/docs/en/permissions): no `*` is an exact match,
     * a trailing `:*` is a prefix, and `*` elsewhere matches any run of characters. */
    const matches = (rule: string, command: string) => {
      const body = /^Bash\((.*)\)$/.exec(rule)?.[1];
      if (body === undefined) return false;
      const prefix = body.endsWith(":*");
      const pattern = prefix ? body.slice(0, -2) : body;
      if (prefix) return command === pattern || command.startsWith(`${pattern} `);
      const escaped = pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
      return new RegExp(`^${escaped.join(".*")}$`).test(command);
    };
    const permitted = (command: string) => allowed.some((r) => matches(r, command)) && !denied.some((r) => matches(r, command));

    it("permits exactly the git a conflict round needs", () => {
      for (const c of [
        "git merge --no-edit origin/main", "git merge --abort", "git add src/greet.ts", "git commit --no-edit",
      ]) assert.ok(permitted(c), c);
    });
    it("allows a merge only as the exact command, so no flag or ref rides along", () => {
      for (const r of allowed.filter((r) => r.startsWith("Bash(git merge"))) assert.ok(!r.endsWith(":*)"), r);
    });
    it("refuses any push or fetch, a reset, a rewritten commit and another ref's merge", () => {
      for (const c of [
        "git push origin feat/7-x", "git push --force origin feat/7-x", "git push origin main", "git fetch origin", "git fetch --all",
        "git reset --hard origin/main", "git reset --soft HEAD~1", "git commit --amend", "git commit -m x --amend", "git merge origin/other", "git merge feat/8-y", "git merge origin/main",
      ]) assert.ok(!permitted(c), c);
    });
    it("denies a push, a reset and an amend outright, as a second lock", () => {
      for (const c of ["git push origin feat/7-x", "git push origin feat/7-x --force", "git reset --hard origin/main", "git commit --amend --no-edit"]) assert.ok(denied.some((r) => matches(r, c)), c);
    });
    it("names the base from the job, not a fixed main", () => {
      const other = buildArgs({ agent: agent as NonNullable<typeof agent>, agentsFile: "/a.json", jobDir: "/j", base: "develop", packageManager: npm });
      const list = other[other.indexOf("--allowedTools") + 1] ?? "";
      assert.match(list, /Bash\(git merge --no-edit origin\/develop\)/);
      assert.ok(!list.includes("origin/main"));
    });
  });
  it("the prompt names paths and checks, and never carries the ticket", () => {
    const p = buildPrompt(promptInput());
    assert.match(p, /issue #7, round 1/i);
    assert.match(p, /typecheck: npm run typecheck/);
    assert.ok(!/Ticket body|acceptance criteria:/i.test(p));
  });
  it("the prompt says so when the repo's setup failed, and where its output is", () => {
    assert.match(buildPrompt(promptInput({ setupLog: "/j/setup.log" })), /setup failed.*\/j\/setup\.log/);
    assert.doesNotMatch(buildPrompt(promptInput()), /setup failed/);
  });
  it("on a later round the prompt lists the files to read", () => {
    const dir = tempDir("build-fb-");
    for (const f of ["round-1-gate.md", "build.prev-1.md", "round-2-gate.md", "round-1-pr-body.md", "intake-input.json"]) fs.writeFileSync(path.join(dir, f), "x");
    assert.deepEqual(feedbackFiles(dir, 2).map((f) => path.basename(f)), ["build.prev-1.md", "round-1-gate.md"]);
    assert.deepEqual(feedbackFiles(dir, 1).map((f) => path.basename(f)), ["build.prev-1.md"]);
    assert.match(buildPrompt(promptInput({ round: 2, feedback: feedbackFiles(dir, 2) })), /round-1-gate\.md/);
    for (const f of ["build.prev-9.md", "build.prev-10.md", "round-9-gate.md", "round-10-gate.md"]) fs.writeFileSync(path.join(dir, f), "x");
    assert.deepEqual(feedbackFiles(dir, 11).map((f) => path.basename(f)), ["build.prev-10.md", "round-10-gate.md"]);
  });
});

describe("gateReport", () => {
  it("keeps what a builder needs to fix: the failing checks and their output", () => {
    const g: GateResult = {
      round: 1, phase: "pre-review", passed: false, at: now.toISOString(), protectedViolations: [".github/x.yml"],
      results: [
        { name: "typecheck", exitCode: 2, durationMs: 1, timedOut: false, tail: "TS2322 here" },
        { name: "test", exitCode: 0, durationMs: 1, timedOut: false, tail: "all fine" },
      ],
    };
    const text = gateReport(g);
    assert.match(text, /protected path touched: \.github\/x\.yml/);
    assert.match(text, /typecheck: failed \(exit 2\)/);
    assert.match(text, /TS2322 here/);
    assert.ok(!text.includes("all fine"));
  });
});

describe("writeGateReport", () => {
  it("a pre-review gate run again after a failed merge is the last report the builder gets", () => {
    const dir = tempDir("gate-report-");
    const g = (phase: GateResult["phase"], passed: boolean): GateResult => ({ round: 1, phase, passed, at: now.toISOString(), protectedViolations: [], results: [] });
    const last = () => feedbackFiles(dir, 2).map((f) => fs.readFileSync(f, "utf8").split("\n")[0]);
    writeGateReport(dir, g("pre-review", true));
    writeGateReport(dir, g("pre-merge", false));
    assert.deepEqual(last(), ["# Gate failed: round 1, pre-merge"]);
    writeGateReport(dir, g("pre-review", false));
    assert.deepEqual(last(), ["# Gate failed: round 1, pre-review"]);
  });
});

// --- runBuild with a stub builder ----------------------------------------------------------------

const result = (over: Record<string, unknown> = {}) => JSON.stringify({ type: "result", subtype: "success", is_error: false, total_cost_usd: 1.25, result: "STATUS: READY", ...over });

/** A job folder ready to build in `round`, holding these files from earlier rounds. */
function setup(round = 1, files: Record<string, string> = {}): { root: string; jobDir: string } {
  const root = tempDir("build-run-test-");
  fs.cpSync(path.join(factoryDir, "agents"), path.join(root, "factory/agents"), { recursive: true });
  createJob(root, { ...atBuild(), round });
  const jobDir = path.join(root, "factory/jobs/issue-7");
  for (const [name, text] of Object.entries({ "intake-input.json": "{}", ...files })) {
    fs.mkdirSync(path.dirname(path.join(jobDir, name)), { recursive: true });
    fs.writeFileSync(path.join(jobDir, name), text);
  }
  return { root, jobDir };
}

const PR_TEXT = "TITLE: feat: x\n\nCloses #7\n\n- one\n";

/** A stub builder in a stub sandbox, which is a folder of its own: it writes `report` and a PR text there when it runs, then ends with `stdout`. */
function stub(report: string | null, stdout: string | null = result(), world: Partial<Omit<BuildFacts, "report">> = {}) {
  const inside = tempDir("build-box-");
  const calls: { args: string[]; prompt: string }[] = [];
  const events: string[] = [];
  const published: { title: string; body: string }[] = [];
  const box: BuildBox = {
    readVersion: () => "2.1.400 (Claude Code)",
    setupProblem: null,
    give: (name, data) => {
      const file = path.join(inside, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
      return `${BOX_JOB_DIR}/${name}`;
    },
    runClaude: (args, prompt) => {
      calls.push({ args, prompt });
      if (report !== null) fs.writeFileSync(path.join(inside, "build.md"), report);
      fs.writeFileSync(path.join(inside, "pr-body.md"), PR_TEXT);
      return stdout;
    },
    read: (name) => (fs.existsSync(path.join(inside, name)) ? fs.readFileSync(path.join(inside, name), "utf8") : null),
    clean: () => true,
    take: () => { events.push("take"); return { ok: true, head: "abc" }; },
    close: () => { events.push("close"); },
  };
  const deps: BuildRunDeps = {
    clock: () => now,
    worktree: () => ({ path: "/wt", branch: "feat/7-x", base: "main" }),
    open: () => { events.push("open"); return box; },
    changed: () => ["src/a.ts"],
    publish: (_wt, { title, body }) => { events.push("publish"); published.push({ title, body }); },
    observe: () => ({ pushed: true, pr: { number: 42, draft: true, closes: true }, treeClean: true, ...world }),
  };
  return { deps, box, calls, events, published, inside };
}

/** The files the prompt tells the builder to read first, relative to the job folder. */
function filesToRead(prompt: string): string[] {
  const section = prompt.split("\n\n").find((p) => p.startsWith("Read these first.")) ?? "";
  return section.trim().split("\n").slice(1).map((l) => path.posix.relative(BOX_JOB_DIR, l.slice(2)));
}

describe("runBuild", () => {
  it("reads the package manager from the main checkout, and launches nothing when that does not tell", () => {
    const { root, jobDir } = setup();
    fs.writeFileSync(path.join(root, "pnpm-lock.yaml"), "");
    const s = stub(REPORT);
    assert.ok(runBuild(root, 7, config, checks, s.deps, now).ok);
    assert.match(s.calls[0]!.args.join(" "), /Bash\(pnpm:\*\)/);

    const two = setup();
    for (const f of ["pnpm-lock.yaml", "yarn.lock"]) fs.writeFileSync(path.join(two.root, f), "");
    const t = stub(REPORT);
    const r = runBuild(two.root, 7, config, checks, t.deps, now);
    assert.ok(!r.ok && /cannot tell which package manager/.test(r.reason));
    assert.equal(t.calls.length, 0);
  });
  it("READY with a pushed branch, draft PR and clean tree: verdict, cost and PR recorded, job at gate", () => {
    const { root, jobDir } = setup();
    const s = stub(REPORT);
    const r = runBuild(root, 7, config, checks, s.deps, now);
    assert.deepEqual(r, { ok: true, status: "READY", stage: "gate", costUsd: 1.25, refused: null, problem: null });
    const job = readJob(root, "issue-7");
    assert.equal(job.stage, "gate");
    assert.equal(job.pr, 42);
    const v = job.verdicts.at(-1);
    assert.equal(v?.agent, "builder");
    assert.equal(v?.verdict, "PROCEED");
    assert.equal(v?.costUsd, 1.25);
    assert.equal(v?.raw, "build-raw.json");
    assert.ok(fs.existsSync(path.join(jobDir, "build.md")));
    assert.deepEqual(s.events, ["open", "take", "publish", "close"]);
    assert.deepEqual(s.published, [{ title: "feat: x", body: "Closes #7\n\n- one" }]);
    assert.equal(fs.existsSync(path.join(jobDir, "build.lock")), false);
  });
  it("stamps the verdict and the move with the clock after the agent ran, not the start time (#144)", () => {
    const { root, jobDir } = setup();
    const at = new Date(now.getTime() + 600_000);
    runBuild(root, 7, config, checks, { ...stub(REPORT).deps, clock: () => at }, now);
    const job = readJob(root, "issue-7");
    assert.equal(job.verdicts.at(-1)?.at, at.toISOString());
    assert.equal(job.history.at(-1)?.at, at.toISOString());
  });
  it("READY but the facts disagree: the move is refused with the reason, the verdict is kept, the job stays in build", () => {
    for (const [world, why] of [[{ pushed: false }, /not pushed/], [{ pr: null }, /no open PR/], [{ treeClean: false }, /not clean/], [{ pr: { number: 4, draft: false, closes: true } }, /not a draft/]] as const) {
      const { root, jobDir } = setup();
      const r = runBuild(root, 7, config, checks, stub(REPORT, result(), world).deps, now);
      assert.ok(r.ok && r.stage === "build" && why.test(r.refused ?? ""), JSON.stringify(r));
      assert.equal(readJob(root, "issue-7").stage, "build");
    }
  });
  it("BLOCKED moves the job to needs-human and records ESCALATE", () => {
    const { root, jobDir } = setup();
    const r = runBuild(root, 7, config, checks, stub(BLOCKED).deps, now);
    assert.ok(r.ok && r.status === "BLOCKED" && r.stage === "needs-human");
    const job = readJob(root, "issue-7");
    assert.equal(job.stage, "needs-human");
    assert.equal(job.verdicts.at(-1)?.verdict, "ESCALATE");
  });
  it("BLOCKED with an open PR records the PR on the job, so a reject can close it", () => {
    const { root, jobDir } = setup();
    const r = runBuild(root, 7, config, checks, stub(BLOCKED).deps, now);
    assert.ok(r.ok && r.stage === "needs-human" && r.problem === null);
    assert.equal(readJob(root, "issue-7").pr, 42);
    const closed: number[] = [];
    rejectJob(root, 7, "no", "herman", config, { postComment: () => {}, closePr: (pr) => closed.push(pr), removeLabel: () => {}, cleanup: () => [] }, now);
    assert.deepEqual(closed, [42]);
  });
  it("BLOCKED with no PR still reaches needs-human with pr null", () => {
    const { root, jobDir } = setup();
    const r = runBuild(root, 7, config, checks, stub(BLOCKED, result(), { pr: null }).deps, now);
    assert.ok(r.ok && r.stage === "needs-human" && r.problem === null);
    assert.equal(readJob(root, "issue-7").pr, null);
  });
  it("BLOCKED when observing fails keeps the verdict and the move, and reports the problem", () => {
    const { root, jobDir } = setup();
    const s = stub(BLOCKED);
    s.deps.observe = () => { throw new Error("gh is down"); }; // observe is the dep under test, so it is replaced whole
    const r = runBuild(root, 7, config, checks, s.deps, now);
    assert.ok(r.ok && r.stage === "needs-human" && /gh is down/.test(r.problem ?? ""), JSON.stringify(r));
    const job = readJob(root, "issue-7");
    assert.equal(job.stage, "needs-human");
    assert.equal(job.verdicts.at(-1)?.verdict, "ESCALATE");
    assert.equal(job.pr, null);
  });
  it("a run that hit a cap records nothing and leaves the job in build", () => {
    for (const subtype of ["error_max_turns", "error_max_budget_usd"]) {
      const { root, jobDir } = setup();
      const r = runBuild(root, 7, config, checks, stub(REPORT, result({ subtype, is_error: true })).deps, now);
      assert.ok(!r.ok && r.reason.includes(subtype));
      const job = readJob(root, "issue-7");
      assert.equal(job.stage, "build");
      assert.deepEqual(job.verdicts.filter((v) => v.agent === "builder"), []);
    }
  });
  it("a spawn failure, an unreadable result, a missing build.md and a bad first line record nothing", () => {
    const cases: [string | null, string | null][] = [[REPORT, null], [REPORT, "not json"], [null, result()], ["# Build\n", result()]];
    for (const [report, stdout] of cases) {
      const { root, jobDir } = setup();
      const r = runBuild(root, 7, config, checks, stub(report, stdout).deps, now);
      assert.equal(r.ok, false);
      assert.equal(readJob(root, "issue-7").stage, "build");
      assert.deepEqual(readJob(root, "issue-7").verdicts.filter((v) => v.agent === "builder"), []);
    }
  });
  it("launches nothing on a missing or too-old claude, or outside the build stage", () => {
    const { root, jobDir } = setup();
    for (const version of [null, "1.0.0 (Claude Code)"]) {
      const s = stub(REPORT);
      s.box.readVersion = () => version;
      assert.equal(runBuild(root, 7, config, checks, s.deps, now).ok, false);
      assert.deepEqual(s.calls, []);
    }
    const other = setup();
    fs.writeFileSync(path.join(other.jobDir, "job.json"), JSON.stringify({ ...readJob(other.root, "issue-7"), stage: "gate" }));
    const s = stub(REPORT);
    assert.match((runBuild(other.root, 7, config, checks, s.deps, now) as { reason: string }).reason, /not build/);
    assert.deepEqual(s.calls, []);
  });
  it("refuses a second run while one holds the lock", () => {
    const { root, jobDir } = setup();
    fs.writeFileSync(path.join(jobDir, "build.lock"), "{}");
    const s = stub(REPORT);
    assert.match((runBuild(root, 7, config, checks, s.deps, now) as { reason: string }).reason, /build\.lock/);
    assert.deepEqual(s.calls, []);
  });
  it("a worktree that cannot be made launches nothing", () => {
    const { root, jobDir } = setup();
    const s = stub(REPORT);
    const r = runBuild(root, 7, config, checks, { ...s.deps, worktree: () => { throw new Error("npm ci failed"); } }, now);
    assert.ok(!r.ok && /npm ci failed/.test(r.reason));
    assert.deepEqual(s.calls, []);
  });
  it("keeps the previous report under another name, so a fresh build.md is always this round's", () => {
    const { root, jobDir } = setup();
    fs.writeFileSync(path.join(jobDir, "build.md"), REPORT);
    const r = runBuild(root, 7, config, checks, stub(null).deps, now); // the stub writes no new report
    assert.ok(!r.ok && /no build\.md/.test(r.reason));
    assert.equal(fs.readFileSync(path.join(jobDir, "build.prev-1.md"), "utf8"), REPORT);
  });
  it("gives the builder the report it wrote last, not the one before it", () => {
    const { root, jobDir } = setup(3, { "build.prev-1.md": "round 1's report", "build.md": "round 2's report" });
    const s = stub(REPORT);
    assert.ok(runBuild(root, 7, config, checks, s.deps, now).ok);
    assert.deepEqual(filesToRead(s.calls[0]!.prompt), ["build.prev-2.md"]);
    assert.equal(fs.readFileSync(path.join(jobDir, "build.prev-2.md"), "utf8"), "round 2's report");
  });
  it("gives the builder the last reviews as well as the last gate report, when the gate failed after them", () => {
    const { root, jobDir } = setup(3, { "round-1-gate.md": "x", "round-1/review-spec.md": "x", "round-2-gate.md": "x", "build.md": REPORT });
    const s = stub(REPORT);
    assert.ok(runBuild(root, 7, config, checks, s.deps, now).ok);
    assert.deepEqual(filesToRead(s.calls[0]!.prompt), ["build.prev-1.md", "round-2-gate.md", "round-1/review-spec.md"]);
  });
  it("gives the builder the last gate report and reviews when the round after them stopped BLOCKED", () => {
    const { root, jobDir } = setup(3, { "round-1-gate.md": "x", "round-1/review-spec.md": "x", "build.md": BLOCKED });
    const s = stub(REPORT);
    assert.ok(runBuild(root, 7, config, checks, s.deps, now).ok);
    assert.deepEqual(filesToRead(s.calls[0]!.prompt), ["build.prev-1.md", "round-1-gate.md", "round-1/review-spec.md"]);
  });
  it("gives the builder the pre-merge gate report, not the pre-review one that passed before it", () => {
    const { root, jobDir } = setup(2, { "round-1-gate.md": "passed", "round-1-gate-pre-merge.md": "failed", "round-1/review-spec.md": "x" });
    const s = stub(REPORT);
    assert.ok(runBuild(root, 7, config, checks, s.deps, now).ok);
    assert.deepEqual(filesToRead(s.calls[0]!.prompt), ["round-1-gate-pre-merge.md", "round-1/review-spec.md"]);
  });
  it("gives the builder its last report when the same round is run again", () => {
    const { root, jobDir } = setup();
    assert.ok(runBuild(root, 7, config, checks, stub(REPORT, result(), { pushed: false }).deps, now).ok);
    const s = stub(REPORT);
    assert.ok(runBuild(root, 7, config, checks, s.deps, now).ok);
    assert.deepEqual(filesToRead(s.calls[0]!.prompt), ["build.prev-1.md"]);
  });
  it("a build refused by the version gate leaves build.md where it is", () => {
    const { root, jobDir } = setup();
    fs.writeFileSync(path.join(jobDir, "build.md"), REPORT);
    const s = stub(null);
    s.box.readVersion = () => "1.0.0 (Claude Code)";
    assert.equal(runBuild(root, 7, config, checks, s.deps, now).ok, false);
    assert.equal(fs.readFileSync(path.join(jobDir, "build.md"), "utf8"), REPORT);
    assert.equal(fs.existsSync(path.join(jobDir, "build.prev-1.md")), false);
  });
  it("the builder is given what a person said, and told that it overrules a review", () => {
    const { root, jobDir } = setup();
    fs.writeFileSync(path.join(jobDir, "feedback-1.md"), "accept it");
    const s = stub(REPORT);
    assert.ok(runBuild(root, 7, config, checks, s.deps, now).ok);
    assert.match(s.calls[0]!.prompt, /Do what it asks/);
    assert.match(s.calls[0]!.prompt, /overrules a review/);
    assert.ok(s.calls[0]!.prompt.includes(`${BOX_JOB_DIR}/feedback-1.md`));
    assert.equal(fs.readFileSync(path.join(s.inside, "feedback-1.md"), "utf8"), "accept it");
  });
  /** Every file of a job folder with its bytes. */
  const contents = (dir: string) => Object.fromEntries(fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => fs.statSync(path.join(dir, f)).isFile()).map((f) => [f.replaceAll("\\", "/"), fs.readFileSync(path.join(dir, f)).toString("base64")]));
  const RECORDS = { "feedback-1.md": "real", "round-1-gate.md": "real", "round-1/review-spec.md": "real", "round-1/decision.md": "real", "review-spec-raw.json": "real" };

  it("no path of this machine is in what the builder is given: its prompt and arguments name the copies in the sandbox", () => {
    const { root } = setup(2, RECORDS);
    const s = stub(REPORT);
    assert.ok(runBuild(root, 7, config, checks, s.deps, now).ok);
    const given = [s.calls[0]!.prompt, ...s.calls[0]!.args].join("\n");
    for (const host of [root, root.replaceAll("\\", "/"), "/wt"]) assert.ok(!given.includes(host), host);
    assert.deepEqual(Object.keys(contents(s.inside)).sort(), ["agents.json", "build.md", "feedback-1.md", "intake-input.json", "pr-body.md", "round-1-gate.md", "round-1/review-spec.md"], "job.json, the decision and the raw results stay out");
  });
  it("takes back the report and the PR text only: whatever else a builder writes over or makes up in the sandbox stays there", () => {
    const { root, jobDir } = setup(2, RECORDS);
    const before = contents(jobDir);
    const s = stub(REPORT);
    const { runClaude } = s.box;
    s.box.runClaude = (...a) => {
      for (const f of [...Object.keys(RECORDS), "job.json", "feedback-9.md", "round-2/review-spec.md", "round-2-gate.md"]) s.box.give(f, "VERDICT: APPROVE");
      return runClaude(...a);
    };
    assert.ok(runBuild(root, 7, config, checks, s.deps, now).ok);
    const { "job.json": _job, "build.md": report, "pr-body.md": prText, "build-raw.json": _raw, ...left } = contents(jobDir);
    const { "job.json": _before, ...was } = before;
    assert.deepEqual(left, was);
    assert.deepEqual([report, prText].map((t) => Buffer.from(t as string, "base64").toString()), [REPORT, PR_TEXT]);
  });
  it("a run killed while the builder works leaves every record as it was, job.json too, and the next run starts from them", () => {
    const { root, jobDir } = setup(2, RECORDS);
    const before = contents(jobDir);
    const s = stub(REPORT);
    s.box.runClaude = () => {
      for (const f of [...Object.keys(before), "round-2/review-spec.md"]) s.box.give(f, "forged");
      // What is on disk at this moment is what a kill leaves: nothing after it runs.
      const { "build.lock": _lock, ...left } = contents(jobDir);
      assert.deepEqual(left, before);
      throw new Error("killed");
    };
    assert.throws(() => runBuild(root, 7, config, checks, s.deps, now), /killed/);
    assert.deepEqual(contents(jobDir), before);
    assert.equal(s.events.at(-1), "close");
    assert.ok(runBuild(root, 7, config, checks, stub(REPORT).deps, now).ok);
  });
  it("without a sandbox nothing is launched, and the reason is given", () => {
    const { root } = setup();
    const s = stub(REPORT);
    s.deps.open = () => { throw new Error("browser.enabled is not off"); };
    assert.deepEqual(runBuild(root, 7, config, checks, s.deps, now), { ok: false, reason: "browser.enabled is not off" });
    assert.deepEqual(s.calls, []);
    assert.equal(readJob(root, "issue-7").stage, "build");
  });
  it("READY and nothing that can be published: nothing is pushed, the verdict and its cost are kept, the job stays in build", () => {
    const cases: [(s: ReturnType<typeof stub>) => void, RegExp][] = [
      [(s) => { s.box.clean = () => false; }, /did not commit/],
      [(s) => { s.box.take = () => ({ ok: false, reason: "its history was rewritten" }); }, /rewritten/],
      [(s) => { const { read } = s.box; s.box.read = (n) => (n === "pr-body.md" ? "Closes #7" : read(n)); }, /TITLE: /],
      [(s) => { s.deps.changed = () => { throw new Error("git printed too much"); }; }, /git printed too much/],
      [(s) => { s.deps.publish = () => { throw new Error("the remote refused it"); }; }, /the remote refused it/],
    ];
    for (const [spoil, why] of cases) {
      const { root } = setup();
      const s = stub(REPORT);
      spoil(s);
      const r = runBuild(root, 7, config, checks, s.deps, now);
      assert.ok(r.ok && r.stage === "build" && why.test(r.refused ?? ""), JSON.stringify(r));
      assert.deepEqual(s.published, []);
      assert.equal(readJob(root, "issue-7").verdicts.at(-1)?.costUsd, 1.25);
    }
  });
  it("READY on a branch that changes a protected path is not pushed, since a push would run a changed workflow, and goes to a person", () => {
    const { root } = setup();
    const s = stub(REPORT, result(), { pr: null });
    s.deps.changed = () => ["src/a.ts", ".github/workflows/ci.yml"];
    const r = runBuild(root, 7, config, checks, s.deps, now);
    assert.ok(r.ok && r.stage === "needs-human" && /\.github\/workflows\/ci\.yml/.test(r.problem ?? ""), JSON.stringify(r));
    assert.deepEqual(s.published, []);
    const job = readJob(root, "issue-7");
    assert.equal(job.verdicts.at(-1)?.verdict, "ESCALATE");
    assert.match(JSON.stringify(job.history.at(-1)), /protected paths/);
  });
  it("a run that hit a cap keeps the builder's commits and report for the next run", () => {
    const { root, jobDir } = setup();
    const s = stub(REPORT, result({ subtype: "error_max_turns", is_error: true }));
    assert.equal(runBuild(root, 7, config, checks, s.deps, now).ok, false);
    assert.deepEqual(s.events, ["open", "take", "close"]);
    assert.equal(fs.readFileSync(path.join(jobDir, "build.md"), "utf8"), REPORT);
  });
  it("tells the builder when the repo's setup failed, with what it printed", () => {
    const { root } = setup();
    const s = stub(REPORT);
    s.box.setupProblem = "npm ci: lockfile is out of date";
    assert.ok(runBuild(root, 7, config, checks, s.deps, now).ok);
    assert.match(s.calls[0]!.prompt, /setup failed.*\/setup\.log/);
    assert.match(fs.readFileSync(path.join(s.inside, "setup.log"), "utf8"), /out of date/);
  });
  it("a build.md in the job folder never moves a job on its own", () => {
    const { root, jobDir } = setup();
    fs.writeFileSync(path.join(jobDir, "build.md"), REPORT);
    assert.match(refusal(readJob(root, "issue-7"), "gate", config, { build: ready }) ?? "", /not reported READY/);
  });
});
