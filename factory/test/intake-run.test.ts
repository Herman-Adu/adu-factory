import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import { postRecordedIntake, runIntake, type IntakeRunDeps } from "../src/intake-run.ts";
import { hasReply } from "../src/queue.ts";
import type { IssueFacts } from "../src/intake.ts";
import { ConfigSchema } from "../src/schemas.ts";
import { reopen, transition } from "../src/stages.ts";
import { createJob, newJob, readJob, writeJob } from "../src/store.ts";

const factoryDir = path.resolve(import.meta.dirname, "..");
const config = ConfigSchema.parse(JSON.parse(fs.readFileSync(path.join(factoryDir, "config.json"), "utf8")));
const now = new Date("2026-12-04T00:00:00Z");
const afterAgent = new Date("2026-12-04T00:04:00Z");
const surface = config.surfaces[0] as string;
const issue: IssueFacts = { number: 7, state: "open", isPullRequest: false, labels: [`surface:${surface}`], body: "do a thing", parentIssueUrl: null, comments: [] };

function setup(): string {
  const root = tempDir("intake-run-test-");
  fs.cpSync(path.join(factoryDir, "agents"), path.join(root, "factory/agents"), { recursive: true });
  createJob(root, transition(newJob(7, [surface], now, "t"), "intake", config, "t", now));
  return root;
}

const out = (so: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.0123, structured_output: so, ...extra });
const answer = (over: Record<string, unknown> = {}) => ({ verdict: "PROCEED", risk: "low", surfaces: [surface], questions: [], reason: "", injection_suspected: false, ...over });

function deps(stdout: string | null, posts: string[] = [], version: string | null = "2.1.400 (Claude Code)"): IntakeRunDeps & { calls: string[][] } {
  const calls: string[][] = [];
  return { calls, readVersion: () => version, runClaude: (a) => { calls.push(a); return stdout; }, postComment: (b) => { posts.push(b); }, clock: () => afterAgent };
}

describe("runIntake", () => {
  it("revalidates the current surface label and persists it before launching", () => {
    const other = config.surfaces[1] as string;
    const root = setup(); // the job was created with `surface`; the owner has since corrected the label
    const r = runIntake(root, { ...issue, labels: [`surface:${other}`] }, null, config, deps(out(answer({ surfaces: [other] }))), now);
    assert.ok(r.ok && r.stage === "build");
    assert.deepEqual(readJob(root, "issue-7").surfaces, [other]);
  });
  it("a reopened job keeps the surfaces an earlier diff added, with their floor, beside its current labels", () => {
    const root = setup();
    const j = readJob(root, "issue-7");
    writeJob(root, { ...j, round: 2, budgetStart: 2, surfaces: ["schema", "security"], routes: [{ round: 1, reviewers: ["reviewer-security"], fromDiff: ["security"] }] });
    const r = runIntake(root, { ...issue, labels: ["surface:ui"] }, null, config, deps(out(answer({ surfaces: ["ui"] }))), now);
    assert.ok(r.ok && r.stage === "build");
    const after = readJob(root, "issue-7");
    assert.deepEqual([after.surfaces, after.risk], [["ui", "security"], "high"], "schema was a label, and is gone with it");
  });
  it("a missing or unknown surface label launches nothing", () => {
    for (const labels of [[], ["surface:nope"], [`surface:${surface}`, "surface:nope"]]) {
      const root = setup(); const d = deps(out(answer()));
      const r = runIntake(root, { ...issue, labels }, null, config, d, now);
      assert.equal(r.ok, false);
      assert.deepEqual(d.calls, []);
      assert.equal(readJob(root, "issue-7").stage, "intake");
      assert.equal(fs.existsSync(path.join(root, "factory/jobs/issue-7/intake.lock")), false);
    }
  });
  it("launch to recorded verdict with cost to posted comment, in one run", () => {
    const root = setup(); const posts: string[] = [];
    const r = runIntake(root, issue, null, config, deps(out(answer({ verdict: "NEEDS-INFO", questions: ["Which page?"] })), posts), now);
    assert.ok(r.ok);
    const job = readJob(root, "issue-7");
    assert.equal(job.stage, "needs-info");
    assert.equal(job.verdicts.at(-1)?.verdict, "NEEDS-INFO");
    assert.equal(job.verdicts.at(-1)?.costUsd, 0.0123);
    assert.equal(posts.length, 1);
    assert.match(posts[0] as string, /Which page/);
  });
  it("PROCEED moves to build and posts nothing", () => {
    const root = setup(); const posts: string[] = [];
    const r = runIntake(root, issue, null, config, deps(out(answer()), posts), now);
    assert.ok(r.ok && r.stage === "build");
    assert.deepEqual(posts, []);
  });
  it("success with no valid structured_output is refused and records nothing", () => {
    for (const so of [undefined, { verdict: "PROCEED" }, "PROCEED"]) {
      const root = setup(); const posts: string[] = [];
      const r = runIntake(root, issue, null, config, deps(out(so), posts), now);
      assert.equal(r.ok, false);
      const job = readJob(root, "issue-7");
      assert.equal(job.stage, "intake");
      assert.deepEqual(job.verdicts, []);
      assert.deepEqual(posts, []);
    }
  });
  it("an error run, an unreadable run and a spawn failure are refused", () => {
    for (const stdout of [out(answer(), { is_error: true }), out(answer(), { subtype: "error_max_turns" }), "not json", null]) {
      const root = setup();
      assert.equal(runIntake(root, issue, null, config, deps(stdout), now).ok, false);
      assert.equal(readJob(root, "issue-7").stage, "intake");
    }
  });
  it("a too-old or missing claude launches nothing", () => {
    for (const v of ["2.0.1 (Claude Code)", null]) {
      const root = setup(); const d = deps(out(answer()), [], v);
      const r = runIntake(root, issue, null, config, d, now);
      assert.equal(r.ok, false);
      assert.deepEqual(d.calls, []);
      assert.equal(readJob(root, "issue-7").stage, "intake");
    }
  });
  it("the launch is read-only and never --bare", () => {
    const root = setup(); const d = deps(out(answer()));
    runIntake(root, issue, null, config, d, now);
    assert.ok(d.calls[0]?.includes("--restricted"));
    assert.ok(!d.calls[0]?.includes("--bare"));
  });
  it("a rejected job stays rejected, and only reopen sends it back to intake", () => {
    const root = setup();
    runIntake(root, issue, null, config, deps(out(answer({ verdict: "REJECT", reason: "Out of scope." }))), now);
    assert.equal(readJob(root, "issue-7").stage, "rejected");
    const again = runIntake(root, issue, null, config, deps(out(answer())), now);
    assert.equal(again.ok, false);
    assert.equal(readJob(root, "issue-7").stage, "rejected");
    writeJob(root, reopen(readJob(root, "issue-7"), "mistake", "herman", now));
    assert.equal(readJob(root, "issue-7").stage, "intake");
  });
  it("a second run while one holds the job is refused, and the lock is released afterwards", () => {
    const root = setup(); const posts: string[] = [];
    let inner: ReturnType<typeof runIntake> | undefined;
    const d = deps(out(answer()), posts);
    const run = d.runClaude;
    d.runClaude = (a, p) => { inner = runIntake(root, issue, null, config, deps(out(answer({ verdict: "REJECT", reason: "no" })), posts), now); return run(a, p); };
    assert.ok(runIntake(root, issue, null, config, d, now).ok);
    assert.ok(inner && !inner.ok && /holds/.test(inner.reason));
    assert.equal(readJob(root, "issue-7").stage, "build");
    assert.ok(!fs.existsSync(path.join(root, "factory/jobs/issue-7/intake.lock")));
  });
  it("a result for an older round is not recorded when the job was rejected and reopened meanwhile", () => {
    const root = setup(); const posts: string[] = [];
    const d = deps(out(answer()), posts);
    const run = d.runClaude;
    d.runClaude = (a, p) => {
      const j = readJob(root, "issue-7");
      writeJob(root, reopen({ ...transition({ ...j, verdicts: [{ agent: "intake", round: j.round, verdict: "REJECT", at: now.toISOString() }] }, "rejected", config, "t", now) }, "mistake", "herman", now));
      return run(a, p);
    };
    const r = runIntake(root, issue, null, config, d, now);
    assert.equal(r.ok, false);
    const job = readJob(root, "issue-7");
    assert.equal(job.stage, "intake");
    assert.equal(job.verdicts.length, 1);
    assert.deepEqual(posts, []);
  });
  it("verdict and stage land in one write", () => {
    const root = setup();
    runIntake(root, issue, null, config, deps(out(answer({ verdict: "REJECT", reason: "Out of scope." }))), now);
    const job = readJob(root, "issue-7");
    assert.equal(job.stage, "rejected");
    assert.equal(job.verdicts.length, 1);
  });
  it("stamps the verdict, the move and the comment marker with the time after the agent returned", () => {
    const root = setup();
    let time = now;
    const d = deps(out(answer({ verdict: "REJECT", reason: "Out of scope." })));
    const run = d.runClaude;
    d.runClaude = (a, p) => { time = afterAgent; return run(a, p); };
    d.clock = () => time;
    assert.ok(runIntake(root, issue, null, config, d, now).ok);
    const job = readJob(root, "issue-7");
    const after = afterAgent.toISOString();
    assert.equal(job.verdicts.at(-1)?.at, after);
    assert.equal(job.history.at(-1)?.at, after);
    assert.equal(job.timings.updatedAt, after);
    assert.equal(job.timings.finishedAt, after);
    const marker = JSON.parse(fs.readFileSync(path.join(root, "factory/jobs/issue-7/intake-comment-1.json"), "utf8"));
    assert.equal(marker.claimedAt, after);
  });
  it("a comment made while intake ran is not a reply; one after the verdict time is", () => {
    const root = setup();
    runIntake(root, issue, null, config, deps(out(answer({ verdict: "NEEDS-INFO", questions: ["Which page?"] }))), now);
    const job = readJob(root, "issue-7");
    const comment = (createdAt: string) => ({ author: "owner", association: "OWNER", userType: "User", createdAt, body: "the home page" });
    assert.equal(hasReply(job, [comment("2026-12-04T00:02:00Z")]), false);
    assert.equal(hasReply(job, [comment("2026-12-04T00:05:00Z")]), true);
  });
  it("a failed post can be retried post-only on a rejected job, without the agent or a stage change", () => {
    const root = setup();
    const d = deps(out(answer({ verdict: "REJECT", reason: "Out of scope." })));
    d.postComment = () => { throw new Error("boom"); };
    assert.throws(() => runIntake(root, issue, null, config, d, now), /intake-post/);
    assert.equal(readJob(root, "issue-7").stage, "rejected");
    const bodies: string[] = [];
    assert.equal(postRecordedIntake(root, 7, config, (b) => bodies.push(b), now).posted, false); // marker still claimed
    fs.rmSync(path.join(root, "factory/jobs/issue-7/intake-comment-1.json"));
    assert.equal(postRecordedIntake(root, 7, config, (b) => bodies.push(b), now).posted, true);
    assert.match(bodies[0] as string, /rejected/);
    assert.equal(readJob(root, "issue-7").stage, "rejected");
  });
  it("a refused stale run's raw file is never what a retry posts", () => {
    const root = setup();
    const d = deps(out(answer({ verdict: "REJECT", reason: "Real reason." })));
    d.postComment = () => { throw new Error("boom"); };
    assert.throws(() => runIntake(root, issue, null, config, d, now), /intake-post/);
    // a later, refused run saves a newer, schema-valid raw file
    const dir = path.join(root, "factory/jobs/issue-7");
    fs.writeFileSync(path.join(dir, "intake-raw-2.json"), out(answer({ verdict: "REJECT", reason: "Stale reason." })));
    fs.rmSync(path.join(dir, "intake-comment-1.json"));
    const bodies: string[] = [];
    assert.ok(postRecordedIntake(root, 7, config, (b) => bodies.push(b), now).posted);
    assert.match(bodies[0] as string, /Real reason/);
    assert.equal(readJob(root, "issue-7").verdicts[0]?.raw, "intake-raw.json");
  });
  it("a comment can be posted again from a result saved when the agent named one surface", () => {
    const root = setup();
    const d = deps(out(answer({ verdict: "REJECT", reason: "Out of scope." })));
    d.postComment = () => { throw new Error("boom"); };
    assert.throws(() => runIntake(root, issue, null, config, d, now), /intake-post/);
    const dir = path.join(root, "factory/jobs/issue-7");
    const { surfaces: _, ...rest } = answer({ verdict: "REJECT", reason: "Out of scope." }) as Record<string, unknown>;
    fs.writeFileSync(path.join(dir, "intake-raw.json"), out({ ...rest, surface }));
    fs.rmSync(path.join(dir, "intake-comment-1.json"));
    const bodies: string[] = [];
    assert.deepEqual(postRecordedIntake(root, 7, config, (b) => bodies.push(b), now), { posted: true });
    assert.match(bodies[0] as string, /Out of scope/);
  });
  it("post-only retry refuses a job with no recorded verdict", () => {
    const root = setup();
    assert.equal(postRecordedIntake(root, 7, config, () => assert.fail("posted"), now).posted, false);
  });
});
