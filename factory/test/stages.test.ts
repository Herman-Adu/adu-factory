import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BuildFacts } from "../src/build.ts";
import { ConfigSchema, JobSchema, type GateResult, type Job } from "../src/schemas.ts";
import { IllegalMove, isTerminal, recordGate, recordVerdict, refusal, reopen, transition, verdictOf } from "../src/stages.ts";
import { newJob } from "../src/store.ts";
import { chooseReviewers, reviewersOf, route } from "../src/route.ts";
import fs from "node:fs";

const config = ConfigSchema.parse(JSON.parse(fs.readFileSync(new URL("../config.json", import.meta.url), "utf8")));
const t0 = new Date("2026-11-30T10:00:00Z");

const readyFacts: BuildFacts = {
  report: { ok: true, status: "READY", summary: ["a", "b", "c"] },
  pushed: true, pr: { number: 5, draft: true, closes: true }, treeClean: true,
};
/** A build -> gate move is what a READY builder earns; every other move goes straight through. */
const go = (job: Job, to: Parameters<typeof transition>[1]) =>
  job.stage === "build" && to === "gate"
    ? transition(recordVerdict(job, "builder", "PROCEED", t0), to, config, "test", t0, { build: readyFacts })
    : transition(job, to, config, "test", t0);
const gate = (job: Job, over: Partial<GateResult> = {}): Job =>
  recordGate(job, {
    round: job.round, phase: "pre-review", passed: true, at: t0.toISOString(), protectedViolations: [], results: [], ...over,
  }, t0);

/** queued job taken to the build stage through a stub intake. */
function atBuild(surface = "contract"): Job {
  let j = go(newJob(1, [surface], t0, "test"), "intake");
  j = recordVerdict(j, "intake", "PROCEED", t0, "low");
  return go(j, "build");
}

const approveAll = (job: Job): Job =>
  reviewersOf(job, config)!.reduce((j, r) => recordVerdict(j, r, "APPROVE", t0), job);

describe("illegal moves are refused", () => {
  it("queued cannot jump straight to build", () => {
    assert.throws(() => go(newJob(1, ["contract"], t0, "test"), "build"), IllegalMove);
  });

  it("review needs a passing gate", () => {
    const j = go(atBuild(), "gate");
    assert.throws(() => go(j, "review"), /passing gate/);
    assert.throws(() => go(gate(j, { passed: false }), "review"), /passing gate/);
  });

  it("a gate passed in an earlier round does not count", () => {
    const j = go(atBuild(), "gate");
    assert.throws(() => go(gate(j, { round: 5 }), "review"), IllegalMove);
  });

  it("merge needs the approver's APPROVE, and auto-merge is off", () => {
    let j = go(gate(go(atBuild(), "gate")), "review");
    j = go(approveAll(j), "approve");
    assert.throws(() => go(j, "merging"), /APPROVE/);
    assert.throws(() => go(recordVerdict(j, "approver", "APPROVE", t0), "merging"), /autoMerge is off/);
  });

  it("a terminal job goes nowhere", () => {
    let j = go(newJob(1, ["contract"], t0, "test"), "intake");
    j = go(recordVerdict(j, "intake", "REJECT", t0), "rejected");
    assert.throws(() => go(j, "intake"), /terminal/);
  });

  it("intake cannot proceed without a verdict or a risk", () => {
    const j = go(newJob(1, ["contract"], t0, "test"), "intake");
    assert.throws(() => go(j, "build"), /PROCEED/);
    assert.throws(() => go(recordVerdict(j, "intake", "PROCEED", t0), "build"), /risk/);
  });
});

describe("approval cannot be routed around", () => {
  const autoMerge = { ...config, autoMerge: true };
  const goAuto = (job: Job, to: Parameters<typeof transition>[1], facts = {}) =>
    transition(job, to, autoMerge, "test", t0, facts);
  const atMerging = (): Job => {
    let j = go(gate(go(atBuild(), "gate")), "review");
    j = goAuto(approveAll(j), "approve");
    j = goAuto(recordVerdict(j, "approver", "APPROVE", t0), "merging");
    return goAuto(gate(goAuto(j, "gate"), { phase: "pre-merge" }), "merging");
  };

  it("a passing pre-merge gate alone cannot enter merging", () => {
    const j = gate(go(atBuild(), "gate"), { phase: "pre-merge" });
    assert.throws(() => go(j, "merging"), /approver's APPROVE/);
    assert.throws(() => goAuto(j, "merging"), /approver's APPROVE/);
    const approved = recordVerdict(j, "approver", "APPROVE", t0);
    assert.throws(() => go(approved, "merging"), /autoMerge is off/);
    assert.equal(goAuto(approved, "merging").stage, "merging");
  });

  it("re-gating from merging still needs the approval", () => {
    const back = goAuto(atMerging(), "gate");
    assert.equal(back.stage, "gate");
    assert.equal(goAuto(gate(back, { phase: "pre-merge" }), "merging").stage, "merging");
    assert.throws(() => go(gate(back, { phase: "pre-merge" }), "merging"), /autoMerge is off/);
  });

  it("REJECT or ESCALATE from a reviewer is not approval", () => {
    for (const bad of ["REJECT", "ESCALATE"] as const) {
      let j = go(gate(go(atBuild(), "gate")), "review");
      j = recordVerdict(recordVerdict(j, "reviewer-spec", bad, t0), "reviewer-standards", "APPROVE", t0);
      assert.throws(() => go(j, "approve"), new RegExp(bad));
      assert.throws(() => go(j, "build"), /needs-human/);
      assert.equal(go(j, "needs-human").stage, "needs-human");
    }
  });

  it("merging>merged needs the host to confirm the merge", () => {
    const j = atMerging();
    assert.throws(() => goAuto(j, "merged"), /not merged/);
    assert.throws(() => goAuto(j, "merged", { prMerged: false }), /not merged/);
    assert.equal(goAuto(j, "merged", { prMerged: true }).stage, "merged");
  });
});

describe("the happy path, with auto-merge off", () => {
  it("ends in needs-human, then merged once the host says the PR merged", () => {
    let j = go(gate(go(atBuild(), "gate")), "review");
    assert.throws(() => go(j, "approve"), /waiting for reviewer-spec/);
    j = go(approveAll(j), "approve");
    j = go(recordVerdict(j, "approver", "ESCALATE", t0), "needs-human");
    assert.throws(() => go(j, "merged"), /not merged/);
    j = transition(j, "merged", config, "reconcile", t0, { prMerged: true });
    assert.equal(j.stage, "merged");
    assert.notEqual(j.timings.finishedAt, null);
  });

  it("stamps merged and finishedAt with the host's merged_at, not the caller's clock (#144)", () => {
    let j = go(gate(go(atBuild(), "gate")), "review");
    j = go(approveAll(j), "approve");
    j = go(recordVerdict(j, "approver", "ESCALATE", t0), "needs-human");
    const hostTime = "2026-01-01T00:00:00.000Z";
    j = transition(j, "merged", config, "reconcile", t0, { prMerged: true, mergedAt: hostTime });
    assert.equal(j.history.at(-1)?.at, hostTime);
    assert.equal(j.timings.finishedAt, hostTime);
  });

  it("orders history by position, not time: a host merged_at before the entry ahead of it stays last", () => {
    let j = go(gate(go(atBuild(), "gate")), "review");
    j = go(approveAll(j), "approve");
    j = go(recordVerdict(j, "approver", "ESCALATE", t0), "needs-human");
    const hostTime = "2026-01-01T00:00:00.000Z"; // a person merged while the job sat in needs-human
    j = transition(j, "merged", config, "reconcile", t0, { prMerged: true, mergedAt: hostTime });
    const stored = JobSchema.parse(JSON.parse(JSON.stringify(j)));
    assert.deepEqual(stored.history.slice(-2).map((h) => [h.stage, h.at]), [["needs-human", t0.toISOString()], ["merged", hostTime]]);
    assert.equal(stored.timings.updatedAt, hostTime);
  });
});

describe("rounds", () => {
  it("a failed gate goes back to build once, then to needs-human", () => {
    let j = gate(go(atBuild(), "gate"), { passed: false });
    assert.throws(() => go(j, "needs-human"), /send it back to build/);
    j = go(j, "build");
    assert.equal(j.round, 2);
    assert.equal(j.gate, null);
    j = gate(go(j, "gate"), { passed: false });
    assert.throws(() => go(j, "build"), /needs-human/);
    assert.equal(go(j, "needs-human").stage, "needs-human");
  });

  it("a human resume starts a fresh budget, and round keeps climbing", () => {
    // Round 1 fails, round 2 fails: the budget (2) is spent, so it escalates.
    let j = gate(go(atBuild(), "gate"), { passed: false });
    j = go(go(j, "build"), "gate");
    j = go(gate(j, { passed: false }), "needs-human");
    assert.equal(j.round, 2);

    j = go(j, "build");
    assert.equal(j.round, 3, "round stays monotonic: old verdicts and gates are keyed by it");
    assert.equal(j.budgetStart, 3);

    // A full budget again: one failure goes back to build, the second escalates.
    j = gate(go(j, "gate"), { passed: false });
    assert.throws(() => go(j, "needs-human"), /attempt 1 of 2/);
    j = go(j, "build");
    assert.equal(j.round, 4);
    j = gate(go(j, "gate"), { passed: false });
    assert.throws(() => go(j, "build"), /attempt 2 is the last/);
    assert.equal(go(j, "needs-human").stage, "needs-human");
  });

  it("a job that never needed a human keeps budgetStart at 1", () => {
    let j = gate(go(atBuild(), "gate"), { passed: false });
    j = go(j, "build");
    assert.equal(j.budgetStart, 1);
  });

  it("verdicts from an earlier round do not carry over", () => {
    let j = go(gate(go(atBuild(), "gate")), "review");
    j = recordVerdict(j, "reviewer-spec", "CHANGES", t0);
    j = recordVerdict(j, "reviewer-standards", "APPROVE", t0);
    j = go(j, "build");
    j = go(gate(go(j, "gate")), "review");
    assert.throws(() => go(j, "approve"), /waiting for/);
  });

  it("any CHANGES blocks approve and sends it back", () => {
    let j = go(gate(go(atBuild(), "gate")), "review");
    j = recordVerdict(recordVerdict(j, "reviewer-spec", "CHANGES", t0), "reviewer-standards", "APPROVE", t0);
    assert.throws(() => go(j, "approve"), /CHANGES/);
    assert.equal(go(j, "build").round, 2);
  });
});

describe("routing", () => {
  it("adds reviewers by surface and by risk, without duplicates", () => {
    assert.deepEqual(route(["contract"], "low", config).reviewers, ["reviewer-spec", "reviewer-standards"]);
    assert.deepEqual(route(["ui"], "low", config).reviewers, ["reviewer-spec", "reviewer-standards", "reviewer-ui", "reviewer-ux"]);
    assert.deepEqual(route(["security"], "high", config).reviewers, ["reviewer-spec", "reviewer-standards", "reviewer-security"]);
  });
});

describe("several surfaces", () => {
  const mapped = ConfigSchema.parse({ ...config, surfacePaths: { security: ["src/auth/**"], schema: ["**/*.sql"], docs: ["docs/**"] } });
  const inReview = (over: Partial<Job> = {}): Job => ({ ...newJob(1, ["ui"], t0, "test"), stage: "review", risk: "medium", ...over });

  it("routes the reviewers of every surface, each once", () => {
    assert.deepEqual(route(["ui", "security"], "medium", config).reviewers,
      ["reviewer-spec", "reviewer-standards", "reviewer-ui", "reviewer-ux", "reviewer-security"]);
    assert.deepEqual(route(["ui", "security"], "high", config).reviewers.filter((r) => r === "reviewer-security").length, 1);
  });

  it("the changed files add a surface with its reviewer and its floor, and the round's reviewers go on record", () => {
    const j = chooseReviewers(inReview(), "medium", ["src/page.ts", "src/auth/login.ts"], mapped);
    assert.deepEqual([j.surfaces, j.risk], [["ui", "security"], "high"]);
    assert.deepEqual(j.routes, [{ round: 1, reviewers: ["reviewer-spec", "reviewer-standards", "reviewer-ui", "reviewer-ux", "reviewer-security"], fromDiff: ["security"] }]);
  });

  it("the diff never removes: a surface it added stays in the next round, when the path is no longer touched", () => {
    const one = chooseReviewers(inReview(), "medium", ["src/auth/login.ts"], mapped);
    const two = chooseReviewers({ ...one, round: 2 }, "high", ["src/page.ts"], mapped);
    assert.deepEqual(two.surfaces, ["ui", "security"]);
    assert.ok(reviewersOf(two, mapped)!.includes("reviewer-security"));
    assert.deepEqual(two.routes.map((r) => [r.round, r.fromDiff]), [[1, ["security"]], [2, []]]);
  });

  it("a second run in a round keeps one record for it, with everything the diff added", () => {
    const one = chooseReviewers(inReview(), "medium", ["src/auth/login.ts"], mapped);
    const again = chooseReviewers(one, "high", ["src/auth/login.ts", "db/1.sql"], mapped);
    assert.deepEqual(again.routes.map((r) => [r.round, r.fromDiff]), [[1, ["security", "schema"]]]);
    assert.ok(reviewersOf(again, mapped)!.includes("reviewer-schema"));
  });

  it("a diff that adds nothing leaves the surfaces and the risk alone, with a map or without one", () => {
    for (const [files, c] of [[["docs/a.md"], config], [["src/page.ts"], mapped]] as const) {
      const j = chooseReviewers(inReview({ risk: "low" }), "low", [...files], c);
      assert.deepEqual([j.surfaces, j.risk, j.routes[0]!.fromDiff], [["ui"], "low", []]);
      assert.deepEqual(j.routes[0]!.reviewers, route(["ui"], "low", c).reviewers);
    }
  });

  it("the stage rules wait for the recorded reviewers, not for what routing would say now", () => {
    let j = chooseReviewers(inReview(), "medium", ["src/auth/login.ts"], mapped);
    for (const r of route(["ui"], "medium", config).reviewers) j = recordVerdict(j, r, "APPROVE", t0);
    // `config` has no map, as if the map had gone since: the record still counts.
    assert.match(refusal(j, "approve", config) ?? "", /waiting for reviewer-security/);
    assert.equal(refusal(recordVerdict(j, "reviewer-security", "APPROVE", t0), "approve", config), null);
  });

  it("a round with no record has the reviewers of the job's surfaces and risk; no risk, none", () => {
    assert.deepEqual(reviewersOf(inReview(), config), route(["ui"], "medium", config).reviewers);
    const old = chooseReviewers(inReview(), "medium", ["src/auth/login.ts"], mapped);
    assert.ok(reviewersOf({ ...old, round: 2 }, config)!.includes("reviewer-security"), "from the surfaces the diff added");
    assert.equal(reviewersOf(inReview({ risk: null }), config), null);
  });
});

describe("reopen: the human-only way back from rejected", () => {
  const rejected = (): Job => {
    let j = go(newJob(1, ["contract"], t0, "test"), "intake");
    j = recordVerdict(j, "intake", "REJECT", t0);
    return go(j, "rejected");
  };
  const t1 = new Date("2026-12-02T10:00:00Z");

  it("moves a rejected job to intake, and rejected stays terminal", () => {
    const j = reopen(rejected(), "false positive", "herman", t1);
    assert.equal(j.stage, "intake");
    assert.equal(j.timings.finishedAt, null);
    assert.equal(isTerminal("rejected"), true);
    assert.throws(() => go(rejected(), "intake"), /terminal/);
  });

  it("keeps history and verdicts, and records the reason and who", () => {
    const before = rejected();
    const j = reopen(before, "false positive", "herman", t1);
    assert.deepEqual(j.history.slice(0, -1), before.history);
    assert.deepEqual(j.history.at(-1), { stage: "intake", at: t1.toISOString(), by: "herman", reason: "false positive" });
    assert.deepEqual(j.verdicts, before.verdicts);
  });

  it("clears the rejected round's risk, so intake PROCEED must classify again", () => {
    let j = go(newJob(1, ["contract"], t0, "test"), "intake");
    j = go(recordVerdict(j, "intake", "REJECT", t0, "high"), "rejected");
    assert.equal(j.risk, "high");
    const re = reopen(j, "fp", "herman", t1);
    assert.equal(re.risk, null);
    assert.throws(() => go(recordVerdict(re, "intake", "PROCEED", t1), "build"), /must set a risk/);
  });

  it("the next intake verdict supersedes the old one", () => {
    const j = recordVerdict(reopen(rejected(), "fp", "herman", t1), "intake", "PROCEED", t1, "low");
    assert.equal(verdictOf(j, "intake"), "PROCEED");
    assert.equal(j.verdicts.length, 2);
    assert.equal(go(j, "build").stage, "build");
  });

  it("the old REJECT cannot be reused: rejecting again needs a new intake verdict", () => {
    const j = reopen(rejected(), "fp", "herman", t1);
    assert.equal(verdictOf(j, "intake"), null);
    assert.throws(() => go(j, "rejected"), /intake has not given REJECT/);
    assert.throws(() => go(j, "build"), /PROCEED/);
  });

  it("refuses every other stage, naming it", () => {
    let j = go(newJob(1, ["contract"], t0, "test"), "intake");
    assert.throws(() => reopen(j, "x", "h", t1), /this one is intake/);
    j = recordVerdict(j, "intake", "PROCEED", t0, "low");
    assert.throws(() => reopen(go(j, "build"), "x", "h", t1), /this one is build/);
    const merged = { ...j, stage: "merged" as const };
    assert.throws(() => reopen(merged, "x", "h", t1), /this one is merged/);
    const nh = { ...j, stage: "needs-human" as const };
    assert.throws(() => reopen(nh, "x", "h", t1), /this one is needs-human/);
  });

  it("requires a reason and who", () => {
    assert.throws(() => reopen(rejected(), "", "h", t1), /reason/);
    assert.throws(() => reopen(rejected(), "  ", "h", t1), /reason/);
    assert.throws(() => reopen(rejected(), "r", "", t1), /by/);
  });

  it("a second intake REJECT can be reopened again", () => {
    let j = reopen(rejected(), "first", "herman", t1);
    j = recordVerdict(j, "intake", "REJECT", t1);
    j = go(j, "rejected");
    j = reopen(j, "second", "herman", t1);
    assert.equal(j.stage, "intake");
    assert.equal(j.history.filter((h) => h.reason).length, 2);
  });
});

describe("reject: a person ends a parked job", () => {
  const parked = (stage: "needs-info" | "needs-human"): Job => ({ ...atBuild(), stage });
  const reject = (j: Job, reason?: string) => transition(j, "rejected", config, "herman", t0, reason === undefined ? {} : { reason });

  for (const stage of ["needs-info", "needs-human"] as const) {
    it(`${stage} -> rejected with a reason, kept in the history`, () => {
      const j = reject(parked(stage), "out of scope");
      assert.equal(j.stage, "rejected");
      assert.deepEqual(j.history.at(-1), { stage: "rejected", at: t0.toISOString(), by: "herman", reason: "out of scope" });
      assert.notEqual(j.timings.finishedAt, null);
    });

    it(`${stage} -> rejected refuses a missing or blank reason`, () => {
      assert.throws(() => reject(parked(stage)), /reason is required/);
      assert.throws(() => reject(parked(stage), "  \n"), /reason is required/);
    });
  }

  it("every other edge is unchanged (approve -> merged is the one added: a person merged an approved PR)", () => {
    const allowed: Record<string, string[]> = {
      queued: ["intake"],
      intake: ["build", "needs-info", "rejected"],
      build: ["gate", "needs-human"],
      gate: ["review", "build", "needs-human", "merging"],
      review: ["approve", "build", "needs-human"],
      approve: ["merging", "merged", "needs-human"],
      merging: ["merged", "gate", "needs-human"],
      merged: [],
      "needs-info": ["intake", "rejected"],
      "needs-human": ["build", "merged", "rejected"],
      rejected: [],
    };
    for (const [from, tos] of Object.entries(allowed)) {
      for (const to of Object.keys(allowed)) {
        const j = { ...atBuild(), stage: from } as Job;
        const why = refusal(j, to as never, config, { reason: "r", prMerged: true });
        if (tos.includes(to)) assert.doesNotMatch(why ?? "", /no such edge/, `${from} -> ${to} should be an edge`);
        else assert.match(why ?? "", /no such edge/, `${from} -> ${to} should not be an edge`);
      }
    }
  });
});

describe("autoMerge off: a person merges what the approver approved", () => {
  const atApprove = (): Job => go(approveAll(go(gate(go(atBuild(), "gate")), "review")), "approve");
  const approved = () => recordVerdict(atApprove(), "approver", "APPROVE", t0);

  it("an APPROVE has a legal move once the host shows the PR merged: approve -> merged", () => {
    const j = transition(approved(), "merged", config, "reconcile", t0, { prMerged: true });
    assert.equal(j.stage, "merged");
    assert.notEqual(j.timings.finishedAt, null);
  });
  it("is refused while the PR is not merged, and without the approver's APPROVE", () => {
    assert.throws(() => go(approved(), "merged"), /not merged on the git host/);
    assert.throws(() => transition(atApprove(), "merged", config, "t", t0, { prMerged: true }), /approver's APPROVE/);
    assert.throws(() => transition(recordVerdict(atApprove(), "approver", "ESCALATE", t0), "merged", config, "t", t0, { prMerged: true }), /approver's APPROVE/);
  });
  it("a pre-merge gate can be recorded in merging, and nowhere else but gate", () => {
    const auto = { ...config, autoMerge: true };
    const merging = transition(approved(), "merging", auto, "t", t0);
    const pre = { round: merging.round, phase: "pre-merge" as const, passed: true, at: t0.toISOString(), protectedViolations: [], results: [] };
    assert.equal(recordGate(merging, pre, t0).gate?.phase, "pre-merge");
    assert.throws(() => recordGate(merging, { ...pre, phase: "pre-review" }, t0), IllegalMove);
    assert.throws(() => recordGate(approved(), pre, t0), IllegalMove);
    // And that recorded gate is what lets merging reach merged.
    const done = transition(recordGate(merging, pre, t0), "merged", auto, "t", t0, { prMerged: true });
    assert.equal(done.stage, "merged");
    assert.throws(() => transition(merging, "merged", auto, "t", t0, { prMerged: true }), /pre-merge gate/);
  });
});
