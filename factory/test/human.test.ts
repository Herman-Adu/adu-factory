// The human loop of the spine: feedback, reject, summary, and the slot rule for coming back to work.
// No model, no network: the GitHub calls are stubs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import type { Role } from "../src/agents.ts";
import { answerJob, feedback, newIssue, rejectJob, REJECTION_FILE } from "../src/human.ts";
import { hasReply, slotRefusal, summaryTable } from "../src/queue.ts";
import { IllegalMove } from "../src/stages.ts";
import { ConfigSchema, type Job } from "../src/schemas.ts";
import { createJob, jobDir as storeJobDir, jobId, newJob, readJob, writeJob } from "../src/store.ts";

const configPath = path.resolve(import.meta.dirname, "../config.json");
const bin = path.resolve(import.meta.dirname, "../bin/job.ts");
const config = { ...ConfigSchema.parse(JSON.parse(fs.readFileSync(configPath, "utf8"))), autoMergeProblem: null };
const now = new Date("2026-12-14T10:00:00Z");
const roles: ReadonlySet<Role> = new Set<Role>();
const jobDir = (root: string, n: number) => storeJobDir(root, jobId(n));

function sandbox(concurrency = config.concurrency) {
  const root = tempDir("factory-human-");
  fs.mkdirSync(path.join(root, "factory"));
  fs.writeFileSync(path.join(root, "factory/config.json"), JSON.stringify({ ...config, concurrency }));
  return root;
}
const at = (root: string, issue: number, stage: Job["stage"], over: Partial<Job> = {}) => {
  createJob(root, { ...newJob(issue, ["contract"], now, "test"), stage, ...over });
};
const cli = (root: string, args: string[], input = "") =>
  spawnSync(process.execPath, [bin, ...args], { env: { ...process.env, FACTORY_ROOT: root }, encoding: "utf8", input });

describe("feedback", () => {
  it("moves needs-human to build with a fresh budget, and saves the text as feedback-1.md", () => {
    const root = sandbox();
    at(root, 7, "needs-human", { round: 2 });
    const job = feedback(root, 7, "use the other API\n", "herman", config, roles, now);
    assert.equal(job.stage, "build");
    assert.equal(job.round, 3);
    assert.equal(job.budgetStart, 3);
    const text = fs.readFileSync(path.join(jobDir(root, 7), "feedback-1.md"), "utf8");
    assert.match(text, /herman/);
    assert.match(text, /use the other API/);
    assert.equal(readJob(root, "issue-7").stage, "build");
  });

  it("numbers the next file from the ones already there", () => {
    const root = sandbox();
    at(root, 7, "needs-human");
    fs.writeFileSync(path.join(jobDir(root, 7), "feedback-1.md"), "old");
    fs.writeFileSync(path.join(jobDir(root, 7), "feedback-4.md"), "old");
    feedback(root, 7, "again", "herman", config, roles, now);
    assert.ok(fs.existsSync(path.join(jobDir(root, 7), "feedback-5.md")));
    assert.equal(fs.readFileSync(path.join(jobDir(root, 7), "feedback-4.md"), "utf8"), "old");
  });

  it("refuses empty text and writes nothing", () => {
    const root = sandbox();
    at(root, 7, "needs-human");
    for (const text of ["", "  \n\t"]) assert.throws(() => feedback(root, 7, text, "herman", config, roles, now), /feedback text is required/);
    assert.deepEqual(fs.readdirSync(jobDir(root, 7)), ["job.json"]);
    assert.equal(readJob(root, "issue-7").stage, "needs-human");
  });

  it("refuses any other stage", () => {
    const root = sandbox();
    at(root, 7, "gate");
    assert.throws(() => feedback(root, 7, "x", "herman", config, roles, now), (e) => e instanceof IllegalMove && /needs-human/.test(e.message));
    assert.deepEqual(fs.readdirSync(jobDir(root, 7)), ["job.json"]);
  });

  it("refuses a full house and writes nothing", () => {
    const root = sandbox(1);
    at(root, 7, "needs-human");
    at(root, 8, "gate");
    assert.throws(() => feedback(root, 7, "x", "herman", { ...config, concurrency: 1 }, roles, now), /concurrency 1 reached/);
    assert.deepEqual(fs.readdirSync(jobDir(root, 7)), ["job.json"]);
    assert.equal(readJob(root, "issue-7").stage, "needs-human");
  });

  it("takes the text from stdin through the command, never an argument", () => {
    const root = sandbox();
    at(root, 7, "needs-human");
    const r = cli(root, ["feedback", "7", "--by", "herman"], "from stdin");
    assert.equal(r.status, 0, r.stderr);
    assert.match(fs.readFileSync(path.join(jobDir(root, 7), "feedback-1.md"), "utf8"), /from stdin/);
    assert.equal(cli(root, ["feedback", "7"], "").status, 3);
  });
});

describe("reject", () => {
  const stub = () => {
    const calls: string[] = [];
    return { calls, github: { postComment: (body: string) => void calls.push(`comment:${body}`), closePr: (pr: number) => void calls.push(`close:${pr}`), cleanup: (n: number) => { calls.push(`cleanup:${n}`); return []; }, removeLabel: (label: string) => void calls.push(`unlabel:${label}`) } };
  };

  for (const stage of ["needs-info", "needs-human"] as const) {
    it(`moves ${stage} to rejected, saves rejection.md, posts the reason and closes the PR`, () => {
      const root = sandbox();
      at(root, 7, stage, { pr: 12 });
      const { calls, github } = stub();
      const r = rejectJob(root, 7, "not wanted\n", "herman", config, github, now);
      assert.equal(r.job.stage, "rejected");
      assert.deepEqual(r.problems, []);
      assert.match(fs.readFileSync(path.join(jobDir(root, 7), REJECTION_FILE), "utf8"), /not wanted/);
      assert.equal(readJob(root, "issue-7").history.at(-1)?.reason, "not wanted");
      assert.equal(calls.length, 6);
      assert.match(calls[0] as string, /^comment:.*not wanted/s);
      assert.equal(calls[1], "close:12");
      assert.deepEqual(calls.slice(2, 5), ["unlabel:ready-for-factory", "unlabel:needs-info", "unlabel:needs-human"]);
      assert.equal(calls[5], "cleanup:7");
    });
  }

  it("says the issue is left open for the person to close", () => {
    const root = sandbox();
    at(root, 7, "needs-info");
    const { calls, github } = stub();
    rejectJob(root, 7, "no", "herman", config, github, now);
    assert.match(calls[0] as string, /left open/);
  });

  it("reports a label call that fails and still rejects the job", () => {
    const root = sandbox();
    at(root, 7, "needs-human");
    const { github } = stub();
    const tried: string[] = [];
    const r = rejectJob(root, 7, "no", "herman", config, { ...github, removeLabel: (l: string) => { tried.push(l); if (l === "ready-for-factory") throw new Error("offline"); } }, now);
    assert.deepEqual(tried, ["ready-for-factory", "needs-info", "needs-human"]);
    assert.equal(readJob(root, "issue-7").stage, "rejected");
    assert.equal(r.problems.length, 1);
    assert.match(r.problems[0] as string, /ready-for-factory.*offline/);
  });

  it("closes no PR when the job has none", () => {
    const root = sandbox();
    at(root, 7, "needs-info");
    const { calls, github } = stub();
    rejectJob(root, 7, "no", "herman", config, github, now);
    assert.deepEqual(calls.map((c) => c.split(":")[0]), ["comment", "unlabel", "unlabel", "unlabel", "cleanup"]);
  });

  it("refuses an empty reason and any other stage, with no file and no GitHub call", () => {
    const root = sandbox();
    at(root, 7, "needs-human");
    at(root, 8, "build");
    const { calls, github } = stub();
    assert.throws(() => rejectJob(root, 7, " \n", "herman", config, github, now), /reason is required/);
    assert.throws(() => rejectJob(root, 8, "why", "herman", config, github, now), /no such edge/);
    assert.deepEqual(calls, []);
    assert.deepEqual(fs.readdirSync(jobDir(root, 7)), ["job.json"]);
    assert.equal(readJob(root, "issue-8").stage, "build");
  });

  it("keeps the rejection when GitHub fails, and says what was not done", () => {
    const root = sandbox();
    at(root, 7, "needs-human", { pr: 12 });
    const github = { postComment: () => { throw new Error("offline"); }, closePr: () => { throw new Error("offline"); }, cleanup: () => ["/wt has uncommitted or untracked files"], removeLabel: () => { throw new Error("offline"); } };
    const r = rejectJob(root, 7, "no", "herman", config, github, now);
    assert.equal(readJob(root, "issue-7").stage, "rejected");
    assert.equal(r.problems.length, 6);
    assert.match(r.problems.join("\n"), /offline/);
    assert.match(r.problems.join("\n"), /uncommitted/);
  });
});

describe("a job coming back to work needs a free slot", () => {
  const full = (n: number) => {
    const jobs = Array.from({ length: n }, (_, i) => ({ ...newJob(i + 1, ["contract"], now, "t"), stage: "gate" as const }));
    return jobs;
  };
  const one = { ...config, concurrency: 1 };

  it("applies to needs-info -> intake, needs-human -> build and rejected -> intake", () => {
    for (const [from, to] of [["needs-info", "intake"], ["needs-human", "build"], ["rejected", "intake"]] as const) {
      assert.match(slotRefusal(from, to, full(1), roles, one) ?? "", /concurrency 1 reached/);
      assert.equal(slotRefusal(from, to, [], roles, one), null);
    }
  });

  it("does not apply to moves that take no slot", () => {
    assert.equal(slotRefusal("gate", "build", full(1), roles, one), null);
    assert.equal(slotRefusal("needs-human", "merged", full(1), roles, one), null);
  });

  it("reopen refuses when no slot is free, and leaves the job rejected", () => {
    const root = sandbox(1);
    at(root, 7, "rejected");
    at(root, 8, "gate");
    const r = cli(root, ["reopen", "7", "--reason", "again", "--by", "herman"]);
    assert.equal(r.status, 3);
    assert.match(r.stderr, /concurrency 1 reached/);
    assert.equal(readJob(root, "issue-7").stage, "rejected");
  });

  it("advance needs-human -> build refuses a full house", () => {
    const root = sandbox(1);
    at(root, 7, "needs-human");
    at(root, 8, "gate");
    assert.equal(cli(root, ["advance", "7", "build"]).status, 3);
  });
});

describe("summary", () => {
  const job = (issue: number, over: Partial<Job>, cost?: number): Job => ({
    ...newJob(issue, ["contract"], new Date("2026-12-14T10:00:00Z"), "t"),
    ...over,
    verdicts: cost === undefined ? [] : [{ agent: "builder", round: 1, verdict: "PROCEED", at: now.toISOString(), costUsd: cost }],
  });
  const jobs = [
    job(3, { stage: "needs-human", round: 2, pr: 40, timings: { startedAt: "2026-12-14T10:00:00.000Z", updatedAt: "2026-12-14T10:05:30.000Z", finishedAt: null } }, 1.5),
    job(9, { stage: "rejected", timings: { startedAt: "2026-12-14T10:00:00.000Z", updatedAt: "2026-12-14T10:00:00.000Z", finishedAt: "2026-12-14T11:02:00.000Z" } }, 0.25),
  ];

  it("prints the columns, a dash for no PR, and a total that names what it counts", () => {
    const lines = summaryTable(jobs).split("\n");
    assert.deepEqual(lines[0]?.split(/\s{2,}/), ["job", "issue", "stage", "round", "PR", "cost", "time"]);
    assert.deepEqual(lines[1]?.split(/\s{2,}/), ["issue-3", "3", "needs-human", "2", "#40", "$1.50", "5m"]);
    assert.deepEqual(lines[2]?.split(/\s{2,}/), ["issue-9", "9", "rejected", "1", "-", "$0.25", "1h 2m"]);
    assert.equal(lines[3], "total $1.75, API-equivalent cost of the factory's agents only");
  });

  it("says so when there are no jobs", () => {
    assert.equal(summaryTable([]), "no jobs");
  });
});

describe("answerJob", () => {
  it("posts the person's words on the issue and leaves the job in needs-info for the queue to resume", () => {
    const root = sandbox();
    at(root, 7, "needs-info");
    const posted: string[] = [];
    const job = answerJob(root, 7, "use the staging key\n", "herman", { postComment: (b) => posted.push(b) });
    assert.equal(job.stage, "needs-info");
    assert.equal(posted.length, 1);
    assert.match(posted[0] as string, /use the staging key/);
    assert.equal(readJob(root, "issue-7").stage, "needs-info");
  });

  it("refuses another stage and empty text, and posts nothing", () => {
    const root = sandbox();
    at(root, 7, "build");
    at(root, 8, "needs-info");
    const posted: string[] = [];
    const github = { postComment: (b: string) => posted.push(b) };
    assert.throws(() => answerJob(root, 7, "x", "herman", github), IllegalMove);
    assert.throws(() => answerJob(root, 8, "  \n", "herman", github), IllegalMove);
    assert.deepEqual(posted, []);
  });

  it("the posted answer is what the queue counts as a person's reply", () => {
    const root = sandbox();
    const at0 = new Date(Date.now() - 60_000);
    createJob(root, { ...newJob(7, ["contract"], at0, "test"), stage: "needs-info", history: [{ stage: "needs-info", at: at0.toISOString(), by: "intake" }] });
    const posted: string[] = [];
    const job = answerJob(root, 7, "use the staging key", "herman", { postComment: (b) => posted.push(b) });
    const comment = { author: "herman", association: "OWNER", userType: "User", body: posted[0] as string, createdAt: new Date().toISOString() };
    assert.equal(hasReply(job, [comment]), true);
  });

  it("the CLI refuses empty stdin with the refusal exit code", () => {
    const root = sandbox();
    at(root, 7, "needs-info");
    const r = cli(root, ["answer", "7"], "");
    assert.equal(r.status, 3);
    assert.match(r.stderr, /answer text is required/);
  });
});

describe("newIssue", () => {
  it("takes the first line as the title, the rest as the body, and labels it for the queue and its surface", () => {
    const n = newIssue("Add a dark mode\n\nUsers want it.\n", "ui", config);
    assert.equal(n.title, "Add a dark mode");
    assert.equal(n.body, "Users want it.");
    assert.deepEqual(n.labels, ["ready-for-factory", "surface:ui"]);
  });

  it("labels it for every surface named", () => {
    assert.deepEqual(newIssue("A sign-in page", "ui,security", config).labels, ["ready-for-factory", "surface:ui", "surface:security"]);
    assert.throws(() => newIssue("A sign-in page", "ui,nope", config), /surface nope is not one of/);
    assert.throws(() => newIssue("A sign-in page", " , ", config), /surface/);
  });

  it("refuses an empty request and a surface the repo does not have", () => {
    assert.throws(() => newIssue("  \n", "ui", config), /title/);
    assert.throws(() => newIssue("A title", "nope", config), /surface/);
  });
});
