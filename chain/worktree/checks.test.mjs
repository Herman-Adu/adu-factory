import { describe, expect, it } from "../test-kit.mjs";

import { checksReader, checksVerdict, requiredSources, unreported } from "./checks.mjs";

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
const verdict = (runs, over = {}) => checksVerdict({ runs, named: NAMED, readyAt: READY, now: READY + 40_000, ...over });

/** The workflow run behind a check run; `created` is when its event came in. */
const flow = (r, created, { event = "pull_request", workflow = 1, status = "completed" } = {}) => ({ check_suite_id: r.check_suite.id, event, workflow_id: workflow, status, created_at: at(created) });
/** A workflow run that has not reported the check: a job that `needs` another is listed only when that one ends. */
const silent = (created, over) => flow(run("build", null), created, over);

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
  const later = { now: READY + 121_000 };

  it("its success stands once the runs that ready started are listed, for a check that did not run again", () => {
    const c = run("conventions", "success", before);
    expect(verdict([run("verify", "skipped", before), c]).state).toBe("wait");
    expect(verdict([run("verify", "skipped", before), c, pending("verify")])).toMatchObject({ state: "wait", reason: "verify is in_progress" });
    expect(verdict([run("verify", "skipped", before), c, run("verify", "success")]).state).toBe("ok");
  });

  it("with no run started by ready, it stands after two minutes: CI may not run on ready_for_review", () => {
    const old = [run("verify", "success", before), run("conventions", "success", before)];
    expect(verdict(old)).toMatchObject({ state: "wait", reason: "no verify run since the PR became ready; no conventions run since the PR became ready" });
    expect(verdict(old, later).state).toBe("ok");
  });

  it("it does not stand in the first half minute, while the other new runs may not all be listed", () => {
    const runs = [run("verify", "success", before), run("conventions", "success")];
    expect(verdict(runs, { now: READY + 30_000 }).state).toBe("wait");
    expect(verdict(runs).state).toBe("ok");
  });

  it("nothing it said stands while its own workflow runs again and has not reported it", () => {
    for (const conclusion of ["success", "failure", "cancelled"]) {
      const old = run("verify", conclusion, before);
      const runs = [old, run("conventions", "success")];
      const again = (status) => ({ now: READY + 600_000, workflowRuns: [flow(old, -92), silent(2, { status })] });
      expect(verdict(runs, again("in_progress"))).toMatchObject({ state: "wait", reason: "no verify run yet from the workflow that is running for the ready PR" });
      expect(verdict(runs, again("completed")).state === "wait").toBe(false);
      expect(verdict(runs, { ...again("in_progress"), draftedAt: READY - 30_000 }).state).toBe("wait");
    }
  });

  it("from before the PR went back to draft, it does not stand on another check's new run", () => {
    const runs = [run("verify", "success", { started: -600 }), run("conventions", "success")];
    expect(verdict(runs, { draftedAt: READY - 300_000 })).toMatchObject({ state: "wait", names: ["verify"] });
    expect(verdict(runs, { draftedAt: READY - 300_000, ...later }).state).toBe("ok");
  });

  it("its failure or cancellation is no verdict until a new run has had time to be listed", () => {
    for (const conclusion of ["cancelled", "failure"]) {
      const runs = [run("verify", conclusion, before), run("conventions", "success")];
      expect(verdict(runs).state).toBe("wait");
      expect(verdict(runs, later).state).toBe(conclusion === "failure" ? "fail" : "cancelled");
    }
  });
});

describe("checksVerdict: a check only GitHub requires", () => {
  const ready = [run("verify", "success"), run("conventions", "success")];
  const lint = (runs, workflowRuns = [], over = {}) => verdict([...ready, ...runs], { required: ["verify", "lint"], workflowRuns, ...over });
  const other = (created) => silent(created, { workflow: 2 });

  it("must finish without failing", () => {
    expect(lint([])).toMatchObject({ state: "wait", reason: "no lint run yet" });
    expect(lint([pending("lint")]).state).toBe("wait");
    expect(lint([run("lint", "failure")])).toMatchObject({ state: "fail", names: ["lint"] });
    expect(lint([run("lint", "success")])).toMatchObject({ state: "ok", reason: "verify passed; conventions passed; lint passed" });
  });

  for (const conclusion of ["skipped", "neutral"]) {
    const draft = run("lint", conclusion, { started: -90 });
    const one = run("lint", conclusion);

    it(`passes when the ready PR's run was ${conclusion}`, () => {
      expect(lint([draft, one], [flow(draft, -92), flow(one, 2)])).toMatchObject({ state: "ok", reason: `verify passed; conventions passed; lint was ${conclusion} on the ready PR` });
      // No draft run of its own, but the head's first runs are too old for this one to be the draft's.
      expect(lint([one], [flow(one, 2), other(-200)]).state).toBe("ok");
      // Push and ready came together: the workflow reported it for the draft and for the ready PR.
      const second = run("lint", conclusion);
      expect(lint([one, second], [flow(one, 5), flow(second, 5)]).state).toBe("ok");
      const pushedLater = run("lint", conclusion, { started: 600 });
      expect(lint([pushedLater], [flow(pushedLater, 598)]).state).toBe("ok");
    });

    it(`does not pass on a draft's ${conclusion} run, however late it starts`, () => {
      expect(lint([draft], [flow(draft, -92)]).state).toBe("wait");
      const late = run("lint", conclusion, { started: 4 }); // fixture PR #99: event 2 s before ready, start 4 s after
      expect(lint([late], [flow(late, -2), other(-2)]).state).toBe("wait");
      const together = run("lint", conclusion, { started: 8 }); // fixture PR #74: the push and ready came together
      expect(lint([together], [flow(together, 5), other(5)]).state).toBe("wait");
      const rerun = run("lint", conclusion, { started: 900 }); // re-run by hand: it replays the draft's event
      expect(lint([rerun], [flow(rerun, -92)]).state).toBe("wait");
    });

    it(`does not pass on a draft's ${conclusion} run while the ready PR's workflow has yet to report`, () => {
      const late = run("lint", conclusion, { started: 8 });
      expect(lint([late], [flow(late, 5), silent(5, { status: "in_progress" })]).state).toBe("wait");
      expect(lint([late], [flow(late, 5), silent(5)]).state).toBe("wait");
      expect(lint([late], [flow(late, 5), other(-1)]).state).toBe("wait"); // one event's runs, either side of ready
      expect(lint([draft, late], [flow(draft, -300), flow(late, 5), silent(5, { status: "queued" })]).state).toBe("wait");
    });

    it(`does not pass on a push's ${conclusion} run beside a late draft one`, () => {
      const push = run("lint", conclusion, { started: -3 });
      const late = run("lint", conclusion, { started: 8 });
      expect(lint([push, late], [flow(push, -4, { event: "push" }), flow(late, 5)]).state).toBe("wait");
    });

    it(`${conclusion} passes on a PR that was never a draft, and never on one that still is`, () => {
      expect(lint([one], [], { readyAt: 0 }).state).toBe("ok");
      expect(lint([one], [], { readyAt: null }).state).toBe("wait");
    });
  }

  it("passes when it succeeded on the draft and the ready PR's run skipped it, but a failure is not skipped away", () => {
    const skipped = run("lint", "skipped");
    for (const [conclusion, state] of [["success", "ok"], ["failure", "wait"]]) {
      const draft = run("lint", conclusion, { started: -90 });
      expect(lint([draft, skipped], [flow(draft, -92), flow(skipped, 2)]).state).toBe(state);
    }
  });
});

describe("checksVerdict: commit statuses", () => {
  const status = (context, state) => ({ context, state });
  const ci = (statuses, runs = []) => checksVerdict({ runs, statuses, named: ["ci/x"], readyAt: READY, now: READY });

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
    const v = checksVerdict({ runs: [run("verify", "success")], named: [], required: [], readyAt: READY, now: READY });
    expect(v.state).toBe("fail");
    expect(v.reason).toMatch(/no check to wait for.*requiredChecks.*GitHub requires none/);
  });

  it("the ones GitHub requires are enough", () => {
    expect(checksVerdict({ runs: [run("lint", "success")], named: [], required: ["lint"], readyAt: READY, now: READY }).state).toBe("ok");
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
  const skipped = [run("lint", "skipped", { started: -90 }), run("lint", "skipped")];
  const flows = skipped.map((r, i) => ({ check_suite_id: r.check_suite.id, event: "pull_request", workflow_id: 1, status: "completed", created_at: at(i === 0 ? -92 : 2) }));
  const world = (over = {}) => fakeGh({
    "/rules/branches/main": [], "/branches/main": classic("lint"), "/issues/9/events": [event("labeled", -9), event("ready_for_review", 0)],
    "/check-runs": [{ check_runs: [run("Verify", "success")] }, { check_runs: skipped }],
    "/actions/runs": [{ workflow_runs: flows }],
    "/status": [{ statuses: [] }], ...over,
  });
  const read = (gh, over = {}) => checksReader(gh, { base: "main", named: ["Verify"], pr: 9, now: () => READY + 40_000, ...over });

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

  it("reads the workflow runs only when a check has no verdict of the ready PR alone", () => {
    const gh = world({ "/check-runs": [{ check_runs: [run("Verify", "success"), run("lint", "success")] }] });
    expect(read(gh)(SHA).state).toBe("ok");
    expect(gh.asked.filter((r) => r.includes("/actions/runs")).length).toBe(0);
  });

  it("knows a success from before the PR went back to draft", () => {
    const events = [event("ready_for_review", -900), event("convert_to_draft", -300), event("ready_for_review", 0)];
    const runs = [{ check_runs: [run("Verify", "success", { started: -600 }), run("lint", "success")] }];
    expect(read(world({ "/issues/9/events": events, "/check-runs": runs }))(SHA)).toMatchObject({ state: "wait", names: ["Verify"] });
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

describe("unreported", () => {
  const SHA = "a".repeat(40);
  const missing = (named, statuses = []) => unreported(fakeGh({
    "/rules/branches/main": [], "/branches/main": classic("lint"), "/check-runs": [{ check_runs: [run("verify", "skipped")] }], "/status": [{ statuses }],
  }), { base: "main", named }, SHA);

  it("names the checks with neither a run nor a status on the head", () => {
    expect(missing(["verify", "ci/x"])).toEqual(["ci/x"]);
    expect(missing(["verify", "ci/x"], [{ context: "ci/x", state: "pending" }])).toEqual([]);
  });

  it("goes by what GitHub requires when the config names none", () => {
    expect(missing([])).toEqual(["lint"]);
  });
});
