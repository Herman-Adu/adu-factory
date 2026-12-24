import { describe, expect, it } from "../test-kit.mjs";

import { checksReader, checksVerdict, requiredSources } from "./checks.mjs";

const NAMED = ["verify", "conventions"];
/** When the PR became ready; `at(n)` is n seconds later. */
const READY = Date.parse("2026-12-24T12:00:00Z");
const at = (seconds) => new Date(READY + seconds * 1000).toISOString();

let id = 0;
/** A run of its own check suite, started `started` seconds after the PR became ready. */
const run = (name, conclusion, { status = "completed", started = 5, suite } = {}) => {
  id += 1;
  return { id, name, status, conclusion, started_at: at(started), check_suite: { id: suite ?? id } };
};
const pending = (name, status = "in_progress", over = {}) => run(name, null, { status, ...over });
const verdict = (runs, over = {}) => checksVerdict({ runs, named: NAMED, readyAt: READY, ...over });

describe("checksVerdict: the named checks", () => {
  it("passes when each succeeded", () => {
    expect(verdict([run("verify", "success"), run("conventions", "success")])).toEqual({ state: "ok", reason: "verify passed; conventions passed", names: NAMED });
  });

  it("takes whatever names the repo gives, spelled as GitHub does", () => {
    const named = ["Verify", "Build / web"];
    expect(verdict([run("Verify", "success"), run("Build / web", "success")], { named }).state).toBe("ok");
    expect(verdict([run("verify", "success"), run("Build / web", "success")], { named })).toMatchObject({ state: "wait", reason: "no Verify run yet" });
  });

  it("a missing one is waited for, never passed", () => {
    expect(verdict([run("conventions", "success")])).toMatchObject({ state: "wait", reason: "no verify run yet", names: ["verify"] });
  });

  it("a skipped one is not a pass, also from the run of a ready PR", () => {
    const v = verdict([run("verify", "skipped", { started: -90 }), run("verify", "skipped"), run("conventions", "success")]);
    expect(v.state).toBe("wait");
    expect(v.reason).toMatch(/verify was skipped, which is not a pass/);
  });

  it.each(["failure", "timed_out", "neutral", "action_required", "stale"])("a %s one fails", (conclusion) => {
    const v = verdict([run("verify", conclusion), run("conventions", "success")]);
    expect(v.state).toBe("fail");
    expect(v.reason).toBe(`verify concluded ${conclusion}`);
  });

  it("a cancelled one is told apart from a failure, which outranks it", () => {
    expect(verdict([run("verify", "cancelled"), run("conventions", "success")])).toMatchObject({ state: "cancelled", names: ["verify"] });
    expect(verdict([run("verify", "cancelled"), run("conventions", "failure")])).toMatchObject({ state: "fail", names: ["conventions"] });
  });

  it("a failure is reported even while another check is still running", () => {
    expect(verdict([pending("verify", "queued"), run("conventions", "failure")]).state).toBe("fail");
  });

  it("a newer run outranks an older one, listed either way round", () => {
    const older = run("verify", "success");
    const newer = pending("verify", "queued");
    const c = run("conventions", "success");
    expect(verdict([older, newer, c]).state).toBe("wait");
    expect(verdict([c, newer, older]).state).toBe("wait");
  });

  it("a skipped row never hides a real run, whatever its id", () => {
    // Seen live (fixture PRs #74 and #99): the draft's row was created, and started, after the ready PR's run.
    for (const [real, state] of [[run("verify", "success"), "ok"], [pending("verify"), "wait"], [run("verify", "failure"), "fail"], [run("verify", "cancelled"), "cancelled"]]) {
      expect(verdict([real, run("verify", "skipped", { started: 8 }), run("conventions", "success")]).state).toBe(state);
    }
  });
});

describe("checksVerdict: a run from before the PR became ready", () => {
  const before = { started: -90 };

  it("its success stands once the runs that ready started are listed, for a check that did not run again", () => {
    const c = run("conventions", "success", before);
    expect(verdict([run("verify", "skipped", before), c]).state).toBe("wait");
    expect(verdict([run("verify", "skipped", before), c, pending("verify")])).toMatchObject({ state: "wait", reason: "verify is in_progress" });
    expect(verdict([run("verify", "skipped", before), c, run("verify", "success")]).state).toBe("ok");
  });

  it("a PR taken back to draft and readied again does not merge on its earlier success", () => {
    const old = [run("verify", "success", before), run("conventions", "success", before)];
    expect(verdict(old)).toMatchObject({ state: "wait", reason: "no verify run since the PR became ready; no conventions run since the PR became ready" });
    // A check that skips drafts runs again, so another check's new run does not bring its old success back.
    expect(verdict([run("verify", "skipped", { started: -300 }), ...old, run("conventions", "success")]).state).toBe("wait");
  });
});

describe("checksVerdict: a check only GitHub requires", () => {
  const ready = [run("verify", "success"), run("conventions", "success")];
  const lint = (...runs) => verdict([...ready, ...runs], { required: ["verify", "lint"] });

  it("must finish without failing", () => {
    expect(lint()).toMatchObject({ state: "wait", reason: "no lint run yet" });
    expect(lint(pending("lint")).state).toBe("wait");
    expect(lint(run("lint", "failure"))).toMatchObject({ state: "fail", names: ["lint"] });
    expect(lint(run("lint", "success"))).toMatchObject({ state: "ok", reason: "verify passed; conventions passed; lint passed" });
    expect(lint(run("lint", "neutral"))).toMatchObject({ state: "ok" });
  });

  it("passes when the run of the ready PR skipped it", () => {
    expect(lint(run("lint", "skipped", { started: -90 }), run("lint", "skipped"))).toMatchObject({ state: "ok", reason: "verify passed; conventions passed; lint was skipped on the ready PR" });
    expect(lint(run("lint", "skipped", { started: 600 })).state).toBe("ok"); // a push to a PR that was ready already
  });

  it("does not pass on a draft's skipped or neutral run", () => {
    expect(lint(run("lint", "skipped", { started: -90 })).state).toBe("wait");
    expect(lint(run("lint", "neutral", { started: -90 })).state).toBe("wait");
  });

  it("does not pass on one skipped run that began just after the PR became ready: a draft's can be that late", () => {
    const v = lint(run("lint", "skipped", { started: 8 }));
    expect(v.state).toBe("wait");
    expect(v.reason).toMatch(/lint was skipped, and only a run started by the PR becoming ready may skip it/);
  });

  it("two rows of one run are not two runs", () => {
    expect(lint(run("lint", "skipped", { suite: 7 }), run("lint", "skipped", { suite: 7 })).state).toBe("wait");
  });

  it("passes when skipped on a PR that was never a draft, and never on one that still is", () => {
    const one = [...ready, run("lint", "skipped")];
    expect(verdict(one, { required: ["lint"], readyAt: 0 }).state).toBe("ok");
    expect(verdict(one, { required: ["lint"], readyAt: null }).state).toBe("wait");
  });
});

describe("checksVerdict: commit statuses", () => {
  const status = (context, state) => ({ context, state });
  const ci = (statuses, runs = []) => checksVerdict({ runs, statuses, named: ["ci/x"], readyAt: READY });

  it("count under their context", () => {
    expect(ci([status("ci/x", "success")]).state).toBe("ok");
    expect(ci([status("ci/x", "pending")])).toMatchObject({ state: "wait", reason: "ci/x is pending" });
    expect(ci([status("ci/x", "error")])).toMatchObject({ state: "fail", reason: "ci/x concluded error" });
  });

  it("must pass as well as a run of the same name", () => {
    expect(ci([status("ci/x", "failure")], [run("ci/x", "success")]).state).toBe("fail");
    expect(ci([status("ci/x", "success")], [run("ci/x", "failure")]).state).toBe("fail");
  });
});

describe("checksVerdict: nothing to wait for", () => {
  it("is a refusal, whatever passed", () => {
    const v = checksVerdict({ runs: [run("verify", "success")], named: [], required: [], readyAt: READY });
    expect(v.state).toBe("fail");
    expect(v.reason).toMatch(/no check to wait for.*requiredChecks.*GitHub requires none/);
  });

  it("the ones GitHub requires are enough", () => {
    expect(checksVerdict({ runs: [run("lint", "success")], named: [], required: ["lint"], readyAt: READY }).state).toBe("ok");
  });
});

const RULES = [
  { type: "deletion", ruleset_id: 1 },
  { type: "required_status_checks", ruleset_id: 1, parameters: { required_status_checks: [{ context: "verify" }, { context: "lint" }] } },
];
/** As GitHub answers for a branch with rulesets only. */
const NO_CLASSIC = { protected: true, protection: { enabled: false, required_status_checks: { enforcement_level: "off", contexts: [], checks: [] } } };
const classic = (...contexts) => ({ protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: "everyone", contexts, checks: contexts.map((context) => ({ context, app_id: null })) } } });

/** `gh` over canned answers by the end of the route; every route asked for is kept. */
function fakeGh(answers) {
  const asked = [];
  const answer = (route) => {
    asked.push(route);
    const key = Object.keys(answers).find((k) => route.split("?")[0].endsWith(k));
    if (key === undefined) throw new Error(`unexpected ${route}`);
    return answers[key];
  };
  return { asked, get: answer, pages: answer };
}

describe("requiredSources", () => {
  const sources = (rules, branch) => requiredSources(fakeGh({ "/rules/branches/main": rules, "/branches/main": branch }), "main");

  it("reads rulesets, one source each", () => {
    expect(sources(RULES, NO_CLASSIC)).toEqual([{ ruleset: 1, contexts: ["verify", "lint"] }]);
  });

  it("reads classic protection with no ruleset", () => {
    expect(sources([], classic("Verify", "Lint"))).toEqual([{ ruleset: null, contexts: ["Verify", "Lint"] }]);
  });

  it("reads both, and an unprotected branch as none", () => {
    expect(sources(RULES, classic("e2e")).flatMap((s) => s.contexts)).toEqual(["verify", "lint", "e2e"]);
    expect(sources([], { protected: false })).toEqual([]);
  });

  it("a protected branch that does not show its protection is unreadable, not unprotected", () => {
    expect(() => sources([], { protected: true })).toThrow(/does not show/);
  });

  it("a branch name with a slash is one segment of the route", () => {
    const gh = { asked: [], pages: (r) => (gh.asked.push(r), []), get: (r) => (gh.asked.push(r), { protected: false }) };
    requiredSources(gh, "release/1", "o/r");
    expect(gh.asked).toEqual(["repos/o/r/rules/branches/release%2F1?per_page=100", "repos/o/r/branches/release%2F1"]);
  });
});

describe("checksReader", () => {
  const SHA = "a".repeat(40);
  const event = (name, seconds) => ({ event: name, created_at: at(seconds) });
  const world = (over = {}) => fakeGh({
    "/rules/branches/main": [], "/branches/main": classic("lint"), "/issues/9/events": [event("labeled", -9), event("ready_for_review", 0)],
    "/check-runs": [{ check_runs: [run("Verify", "success")] }, { check_runs: [run("lint", "skipped", { started: -90 }), run("lint", "skipped")] }],
    "/status": [{ statuses: [] }], ...over,
  });
  const read = (gh, over = {}) => checksReader(gh, { base: "main", named: ["Verify"], pr: 9, ...over });

  it("joins the named checks, classic protection, every page of runs and when the PR became ready", () => {
    expect(read(world())(SHA)).toMatchObject({ state: "ok", reason: "Verify passed; lint was skipped on the ready PR" });
  });

  it("reads the protection and the ready time once, the runs every time", () => {
    const gh = world();
    const reader = read(gh);
    reader(SHA);
    reader(SHA);
    const times = (part) => gh.asked.filter((r) => r.includes(part)).length;
    expect(["/rules/", "/events", "/check-runs"].map(times)).toEqual([1, 1, 2]);
  });

  it("nothing named and nothing required is a refusal", () => {
    expect(read(world({ "/branches/main": { protected: false } }), { named: [] })(SHA).state).toBe("fail");
  });

  it("waits while GitHub has not listed the ready event of a PR just taken out of draft", () => {
    for (const events of [[], [event("ready_for_review", -900), event("convert_to_draft", -600)]]) {
      expect(read(world({ "/issues/9/events": events }), { fromDraft: true })(SHA)).toMatchObject({ state: "wait", reason: "GitHub has not listed when the PR became ready" });
    }
  });

  it("a PR with no such event was never a draft; with no PR a skipped run never counts", () => {
    expect(read(world({ "/issues/9/events": [] }))(SHA).state).toBe("ok");
    expect(read(world(), { pr: null })(SHA).state).toBe("wait");
  });

  it("a protection that cannot be read is thrown, never taken for none", () => {
    const gh = world();
    gh.pages = () => { throw new Error("HTTP 403"); };
    expect(() => read(gh)(SHA)).toThrow(/403/);
  });
});
