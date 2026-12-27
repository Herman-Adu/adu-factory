// The queue and create rules, with no model, no network and no clock.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import type { Role } from "../src/agents.ts";
import { toQueueIssues } from "../src/github.ts";
import type { IssueFacts } from "../src/intake.ts";
import { acquireLock } from "../src/lock.ts";
import { createRefusals, formatRow, hasReply, planQueue, type QueueIssue, type Row } from "../src/queue.ts";
import { ConfigSchema, STAGES, type Job, type Stage } from "../src/schemas.ts";
import { isTerminal, PARKED, recordVerdict } from "../src/stages.ts";
import { newJob } from "../src/store.ts";

const config = { ...ConfigSchema.parse(JSON.parse(fs.readFileSync(new URL("../config.json", import.meta.url), "utf8"))), autoMergeProblem: null };
const t0 = new Date("2026-12-01T00:00:00Z");
const all: ReadonlySet<Role> = new Set<Role>(["intake", "builder"]);

const job = (issue: number, stage: Stage, over: Partial<Job> = {}): Job => ({ ...newJob(issue, ["contract"], t0, "test"), stage, ...over });
const issue = (number: number, labels: string[] = ["surface:contract"]): QueueIssue => ({ number, title: `t${number}`, labels });
const plan = (issues: QueueIssue[], jobs: Job[], over: Partial<Parameters<typeof planQueue>[0]> = {}) =>
  planQueue({ issues, jobs, config, roles: all, replied: () => false, prMerged: () => false, ...over });
const actions = (rows: Row[]) => rows.map((r) => `${r.action}:${r.issue}`);

describe("planQueue", () => {
  it("starts new issues in number order, up to the free slots, and holds the rest", () => {
    const rows = plan([issue(3), issue(1), issue(2)], []);
    assert.deepEqual(actions(rows), ["new:1", "new:2", "hold:3"]);
    assert.match(rows[2]!.note, /concurrency 2 reached/);
  });

  it("running jobs take their slots first", () => {
    const rows = plan([issue(1), issue(2)], [job(1, "build")]);
    assert.deepEqual(actions(rows), ["resume:1", "new:2"]);
    const full = plan([issue(1), issue(2), issue(3)], [job(1, "build"), job(2, "intake")]);
    assert.deepEqual(actions(full), ["resume:1", "resume:2", "hold:3"]);
  });

  it("never reports more running jobs than concurrency, even when jobs outnumber it", () => {
    const jobs = [1, 2, 3, 4].map((n) => job(n, "build"));
    const rows = plan(jobs.map((j) => issue(j.issue)), jobs);
    assert.equal(rows.filter((r) => r.action === "resume" || r.action === "new").length, config.concurrency);
    assert.deepEqual(rows.filter((r) => r.action === "hold").map((r) => r.issue), [3, 4]);
  });

  it("a job parked for a person holds no slot, and says what it waits on", () => {
    const rows = plan([issue(1), issue(2), issue(3)], [job(1, "needs-human", { pr: 9 }), job(2, "needs-info")]);
    assert.deepEqual(actions(rows), ["new:3", "wait:1", "wait:2"]);
    assert.match(rows.find((r) => r.issue === 1)!.note, /merge PR #9/);
    assert.match(rows.find((r) => r.issue === 2)!.note, /author/);
  });

  it("an answered needs-info job resumes and takes a slot", () => {
    const rows = plan([issue(1), issue(2), issue(3)], [job(1, "needs-info"), job(2, "build")], { replied: () => true });
    assert.deepEqual(actions(rows), ["resume:2", "resume:1", "hold:3"]);
  });

  it("a job with no agent for its stage is waiting, not failed, and holds no slot", () => {
    const rows = plan([issue(1), issue(2), issue(3)], [job(1, "review"), job(2, "approve")]);
    assert.deepEqual(actions(rows), ["new:3", "wait:1", "wait:2"]);
    assert.match(rows.find((r) => r.issue === 1)!.note, /no reviewer agent/);
    // The same job runs once the repo has the agent.
    const withReviewer = plan([issue(1)], [job(1, "review")], { roles: new Set<Role>([...all, "reviewer"]) });
    assert.deepEqual(actions(withReviewer), ["resume:1"]);
  });

  describe("an approved job", () => {
    const roles: ReadonlySet<Role> = new Set<Role>(["intake", "builder", "reviewer", "approver"]);
    const approved = (issueNo: number, over: Partial<Job> = {}) => recordVerdict(job(issueNo, "approve", { pr: 9, ...over }), "approver", "APPROVE", t0);
    const off = { ...config, autoMerge: false };
    const on = { ...config, autoMerge: true };

    it("with autoMerge off waits for a person to merge the PR, and holds no slot", () => {
      const rows = plan([issue(1), issue(2), issue(3), issue(4)], [approved(1)], { config: off, roles });
      assert.deepEqual(actions(rows), ["new:2", "new:3", "hold:4", "wait:1"]);
      assert.match(rows.find((r) => r.issue === 1)!.note, /merge PR #9, then run job reconcile 1/);
    });
    it("with autoMerge off, a PR a person merged is a reconcile row", () => {
      const rows = plan([issue(1)], [approved(1)], { config: off, roles, prMerged: () => true });
      assert.deepEqual(actions(rows), ["resume:1"]);
      assert.match(rows[0]!.note, /PR #9 is merged: reconcile/);
    });
    it("with autoMerge on is resumed to run job merge, and takes a slot", () => {
      const rows = plan([issue(1)], [approved(1)], { config: on, roles });
      assert.deepEqual(actions(rows), ["resume:1"]);
      assert.match(rows[0]!.note, /job merge/);
      // It needs no approver agent: the verdict is already given.
      assert.deepEqual(actions(plan([issue(1)], [approved(1)], { config: on })), ["resume:1"]);
    });
    it("a merging job is resumed, not reported as missing a command", () => {
      assert.deepEqual(actions(plan([issue(1)], [job(1, "merging", { pr: 9 })], { config: on, roles })), ["resume:1"]);
    });
    it("a merging job keeps its slot when autoMerge goes off: its merge may still be running, and `job merge` tells", () => {
      assert.deepEqual(actions(plan([issue(1), issue(2), issue(3)], [job(1, "merging", { pr: 9 })], { config: off, roles })), ["resume:1", "new:2", "hold:3"]);
    });
    it("an approve job without a verdict still needs the approver agent", () => {
      const rows = plan([issue(1)], [job(1, "approve", { pr: 9 })], { config: off });
      assert.match(rows[0]!.note, /no approver agent/);
    });
  });

  it("a gate-stage job is run by a script, so it needs no agent", () => {
    assert.deepEqual(actions(plan([issue(1)], [job(1, "gate")])), ["resume:1"]);
  });

  it("every stage gets an action: running stages resume at their own stage, the rest wait or are skipped", () => {
    const everyRole: ReadonlySet<Role> = new Set<Role>(["intake", "builder", "reviewer", "approver"]);
    for (const stage of STAGES) {
      const rows = plan([issue(1)], [job(1, stage, { pr: 9 })], { roles: everyRole });
      assert.equal(rows.length, 1, stage);
      const r = rows[0]!;
      if (isTerminal(stage)) assert.equal(r.action, "skip", stage);
      else if (PARKED.includes(stage)) assert.equal(r.action, "wait", stage);
      else {
        assert.equal(r.action, "resume", stage);
        assert.equal(r.stage, stage, "resumes from the recorded stage, not from the start");
      }
    }
  });

  it("a killed run resumes: a job left mid-step is handed out, and its dead owner's lock can be taken", () => {
    const dir = tempDir("resume-");
    for (const stage of ["intake", "build", "gate"] as const) {
      const lock = path.join(dir, `${stage}.lock`);
      fs.writeFileSync(lock, JSON.stringify({ startedAt: "x", pid: 99999999 }));
      const rows = plan([issue(1)], [job(1, stage)]);
      assert.deepEqual(actions(rows), ["resume:1"], stage);
      assert.equal(rows[0]!.stage, stage);
      assert.equal(acquireLock(lock, t0, () => false), null, "the dead owner's lock is taken over");
    }
  });

  it("a queued job resumes at intake", () => {
    assert.deepEqual(actions(plan([issue(1)], [job(1, "queued")])), ["resume:1"]);
  });

  it("merged and rejected jobs are skipped; a closed issue's running job is not started", () => {
    const rows = plan([issue(1), issue(2)], [job(1, "merged"), job(2, "rejected"), job(5, "build")]);
    assert.deepEqual(actions(rows), ["skip:1", "skip:2", "skip:5"]);
  });

  it("a needs-human job whose PR a person merged is reconciled without taking a slot", () => {
    const rows = plan([issue(1), issue(2), issue(3)], [job(1, "needs-human", { pr: 9 })], { prMerged: () => true });
    assert.deepEqual(actions(rows), ["new:2", "new:3", "resume:1"]);
    assert.match(rows.find((r) => r.issue === 1)!.note, /reconcile/);
  });

  describe("a job whose issue closed when a person merged its PR", () => {
    const off = { ...config, autoMerge: false };
    const approvedOnPr = () => recordVerdict(job(1, "approve", { pr: 9 }), "approver", "APPROVE", t0);

    it("a needs-human job with a merged PR is reconciled though its issue is no longer listed", () => {
      const rows = plan([issue(2)], [job(1, "needs-human", { pr: 9 })], { prMerged: () => true });
      assert.deepEqual(actions(rows), ["new:2", "resume:1"]);
      assert.match(rows.find((r) => r.issue === 1)!.note, /PR #9 is merged: reconcile/);
    });
    it("an approved job awaiting a person's merge is reconciled the same way", () => {
      const rows = plan([], [approvedOnPr()], { config: off, prMerged: () => true });
      assert.deepEqual(actions(rows), ["resume:1"]);
      assert.match(rows[0]!.note, /reconcile/);
    });
    it("a closed issue whose PR is not merged is not reconciled", () => {
      assert.deepEqual(actions(plan([], [job(1, "needs-human", { pr: 9 })])), []);
      assert.deepEqual(actions(plan([], [approvedOnPr()], { config: off })), ["skip:1"]);
    });
    it("a needs-human job with no PR is never asked about a merge", () => {
      assert.deepEqual(actions(plan([], [job(1, "needs-human")], { prMerged: () => true })), []);
    });
    it("a closed issue's running job is still skipped, and its PR is not asked about", () => {
      const rows = plan([], [job(1, "build", { pr: 9 })], { prMerged: () => { throw new Error("asked"); } });
      assert.deepEqual(actions(rows), ["skip:1"]);
    });
  });

  it("an exclusive surface runs one job at a time", () => {
    const schema = (n: number) => issue(n, ["surface:schema"]);
    const rows = plan([schema(1), schema(2), issue(3)], []);
    assert.deepEqual(actions(rows), ["new:1", "hold:2", "new:3"]);
    assert.match(rows[1]!.note, /exclusive/);
    const running = plan([schema(1), schema(2)], [job(1, "build", { surfaces: ["schema"] })]);
    assert.deepEqual(actions(running), ["resume:1", "hold:2"]);
  });

  it("one exclusive surface among several makes the job exclusive, whichever side has the others", () => {
    const both = (n: number) => issue(n, ["surface:ui", "surface:schema"]);
    assert.deepEqual(actions(plan([both(1), issue(2, ["surface:schema"])], [])), ["new:1", "hold:2"]);
    const rows = plan([issue(1), both(2)], [job(1, "build", { surfaces: ["ui", "schema"] })]);
    assert.deepEqual(actions(rows), ["resume:1", "hold:2"]);
    assert.match(rows[1]!.note, /surface schema is exclusive/);
    assert.deepEqual(actions(plan([issue(1), issue(2, ["surface:ui"])], [job(1, "build", { surfaces: ["ui", "schema"] })])), ["resume:1", "new:2"]);
  });

  it("holds an answered job by the labels it has now, not those it was created with", () => {
    const answered = job(2, "needs-info", { surfaces: ["ui"] });
    const rows = plan([issue(1), issue(2, ["surface:ui", "surface:schema"])], [job(1, "build", { surfaces: ["schema"] }), answered], { replied: () => true });
    assert.deepEqual(actions(rows), ["resume:1", "hold:2"]);
    const dropped = plan([issue(1), issue(2, ["surface:ui"])], [job(1, "build", { surfaces: ["schema"] }), { ...answered, surfaces: ["schema"] }], { replied: () => true });
    assert.deepEqual(actions(dropped), ["resume:1", "resume:2"]);
  });

  it("an answered job whose surface labels cannot be used waits, and says why, instead of slipping past the exclusive hold", () => {
    for (const [labels, why] of [[["surface:shcema"], /surface:shcema is not one of/], [[], /at least one surface/]] as const) {
      const rows = plan([issue(1), issue(2, [...labels])], [job(1, "build", { surfaces: ["schema"] }), job(2, "needs-info", { surfaces: ["schema"] })], { replied: () => true });
      assert.deepEqual(actions(rows), ["resume:1", "wait:2"]);
      assert.match(rows[1]!.note, why);
    }
  });

  it("flattens a title so it cannot add a column or a line", () => {
    const line = formatRow({ action: "new", issue: 1, job: "-", stage: "-", note: "a\tb\nc" });
    assert.equal(line, "new\t1\t-\t-\ta b c");
  });
});

describe("createRefusals", () => {
  const facts = (over: Partial<IssueFacts> = {}): IssueFacts => ({
    number: 7, state: "open", isPullRequest: false, labels: ["ready-for-factory", "surface:contract"], body: "", parentIssueUrl: null, comments: [], ...over,
  });

  it("accepts an open, labelled issue with room", () => {
    assert.deepEqual(createRefusals(facts(), config, [], all), []);
  });

  it("refuses an unlabelled issue, a closed one and a pull request", () => {
    assert.match(createRefusals(facts({ labels: ["surface:contract"] }), config, [], all).join(), /not labelled ready-for-factory/);
    assert.match(createRefusals(facts({ state: "closed" }), config, [], all).join(), /closed, not open/);
    assert.match(createRefusals(facts({ isPullRequest: true }), config, [], all).join(), /pull request/);
  });

  it("refuses a ticket labelled for both the work chain and the factory", () => {
    assert.match(
      createRefusals(facts({ labels: ["ready-for-factory", "ready-for-agent", "surface:contract"] }), config, [], all).join(),
      /labelled for both the work chain and the factory; keep one/,
    );
  });

  it("plans a skip, not a new job, for a ticket labelled for both, and it takes no slot", () => {
    const rows = plan([issue(1, ["ready-for-factory", "ready-for-agent", "surface:contract"]), issue(2, ["ready-for-factory", "surface:contract"])], []);
    assert.deepEqual(actions(rows), ["new:2", "skip:1"]);
    assert.match(rows.find((r) => r.issue === 1)!.note, /labelled for both the work chain and the factory/);
  });

  it("refuses and skips a queued ticket labelled no-diff, which would get no worktree", () => {
    const labels = ["ready-for-factory", "no-diff", "surface:contract"];
    assert.match(createRefusals(facts({ labels }), config, [], all).join(), /labelled no-diff, so there is nothing for the factory to build/);
    const [row] = plan([issue(1, labels)], []);
    assert.equal(row?.action, "skip");
    assert.match(row?.note ?? "", /no-diff/);
  });

  it("does not queue a ticket that only carries ready-for-agent", () => {
    assert.match(createRefusals(facts({ labels: ["ready-for-agent", "surface:contract"] }), config, [], all).join(), /not labelled ready-for-factory/);
  });

  it("refuses a missing or unknown surface, which the job cannot be made without", () => {
    assert.match(createRefusals(facts({ labels: ["ready-for-factory"] }), config, [], all).join(), /surface/);
    assert.match(createRefusals(facts({ labels: ["ready-for-factory", "surface:nope"] }), config, [], all).join(), /surface/);
    assert.match(createRefusals(facts({ labels: ["ready-for-factory", "surface:ui", "surface:nope"] }), config, [], all).join(), /surface:nope is not one of/);
  });

  it("accepts a ticket with several surfaces", () => {
    assert.deepEqual(createRefusals(facts({ labels: ["ready-for-factory", "surface:ui", "surface:security"] }), config, [], all), []);
  });

  it("refuses when no concurrency slot is free, and names who holds them", () => {
    const why = createRefusals(facts(), config, [job(1, "build"), job(2, "intake")], all).join();
    assert.match(why, /concurrency 2 reached/);
    assert.match(why, /issue-1, issue-2/);
    // A parked job does not count.
    assert.deepEqual(createRefusals(facts(), config, [job(1, "build"), job(2, "needs-human")], all), []);
  });
});

describe("hasReply", () => {
  const waiting = job(1, "needs-info", { history: [{ stage: "queued", at: "2026-12-01T00:00:00.000Z", by: "t" }, { stage: "needs-info", at: "2026-12-01T01:00:00.000Z", by: "intake" }] });
  const c = (createdAt: string, body: string, userType = "User") => ({ author: "a", association: "NONE", userType, body, createdAt });

  it("compares instants: a reply in the same second as the move, with no milliseconds, is later", () => {
    assert.equal(hasReply(waiting, [c("2026-12-01T01:00:00Z", "hi")]), false);
    assert.equal(hasReply(waiting, [c("2026-12-01T01:00:01Z", "hi")]), true);
  });
  it("is not fooled by the factory's own question, posted just after the move", () => {
    assert.equal(hasReply(waiting, [c("2026-12-01T01:00:05Z", "**adu-factory intake**: this ticket needs more information")]), false);
  });
  it("sees a person's later comment, not an earlier one or a bot's", () => {
    assert.equal(hasReply(waiting, [c("2026-12-01T00:30:00Z", "before")]), false);
    assert.equal(hasReply(waiting, [c("2026-12-01T02:00:00Z", "ci", "Bot")]), false);
    assert.equal(hasReply(waiting, [c("2026-12-01T02:00:00Z", "here you go")]), true);
  });
});

describe("toQueueIssues", () => {
  it("drops pull requests, which the issues API lists beside issues", () => {
    const out = toQueueIssues([
      { number: 1, title: "a", labels: [{ name: "ready-for-factory" }] },
      { number: 2, title: "pr", labels: [], pull_request: { url: "x" } },
    ]);
    assert.deepEqual(out, [{ number: 1, title: "a", labels: ["ready-for-factory"] }]);
  });
});
