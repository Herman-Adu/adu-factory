// The wait for required checks, with a fake clock and no sleeping: no network, no real time.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { toCheckStates, toRequiredContexts } from "../src/github.ts";
import { CHECKS_INTERVAL_MS, CHECKS_TIMEOUT_MS, waitForChecks, type CheckState } from "../src/merge-checks.ts";

/** A clock that only moves when `sleep` is called, and a script of what each read of the states returns. */
function fake(required: string[], script: Array<Record<string, CheckState>>) {
  let t = 0;
  let reads = 0;
  return {
    deps: {
      required: () => required,
      states: () => script[Math.min(reads++, script.length - 1)] as Record<string, CheckState>,
      sleep: (ms: number) => { t += ms; },
      now: () => t,
    },
    reads: () => reads,
    elapsed: () => t,
  };
}

describe("waitForChecks", () => {
  it("waits through pending, then passes when every required check passes", () => {
    const f = fake(["verify", "conventions"], [{}, { verify: "pending" }, { verify: "pass", conventions: "pending" }, { verify: "pass", conventions: "pass" }]);
    assert.deepEqual(waitForChecks(f.deps), { ok: true });
    assert.equal(f.reads(), 4);
    assert.equal(f.elapsed(), 3 * CHECKS_INTERVAL_MS);
  });

  it("nothing required: nothing to wait for", () => {
    const f = fake([], [{}]);
    assert.deepEqual(waitForChecks(f.deps), { ok: true });
    assert.equal(f.reads(), 0);
  });

  it("a failing check stops the wait at once, naming it", () => {
    const f = fake(["verify", "conventions"], [{ verify: "pending" }, { verify: "fail", conventions: "pending" }]);
    assert.deepEqual(waitForChecks(f.deps), { ok: false, reason: "required check failed: verify" });
    assert.equal(f.reads(), 2);
  });

  it("a check that never reports times out, naming it and the cap", () => {
    const f = fake(["verify", "conventions"], [{ conventions: "pass" }]);
    const r = waitForChecks(f.deps, 30_000, 10_000);
    assert.deepEqual(r, { ok: false, reason: "the required checks did not pass within 30s (never reported: verify)" });
    assert.equal(f.elapsed(), 30_000);
  });

  it("a check still running at the cap times out and says it was running", () => {
    const f = fake(["verify"], [{ verify: "pending" }]);
    const r = waitForChecks(f.deps, 30_000, 10_000);
    assert.deepEqual(r, { ok: false, reason: "the required checks did not pass within 30s (still running: verify)" });
  });

  it("the default cap is ten minutes", () => {
    const f = fake(["verify"], [{}]);
    waitForChecks(f.deps);
    assert.equal(f.elapsed(), CHECKS_TIMEOUT_MS);
  });

  it("a required check that passed is not lost to a later failure of another", () => {
    const f = fake(["verify", "conventions"], [{ verify: "pass", conventions: "fail" }]);
    const r = waitForChecks(f.deps);
    assert.deepEqual(r, { ok: false, reason: "required check failed: conventions" });
  });

  it("unreadable required checks or states fail closed", () => {
    const f = fake(["verify"], [{}]);
    const a = waitForChecks({ ...f.deps, required: () => { throw new Error("403"); } });
    assert.deepEqual(a, { ok: false, reason: "could not read the required checks: 403" });
    const b = waitForChecks({ ...f.deps, states: () => { throw new Error("502"); } });
    assert.deepEqual(b, { ok: false, reason: "could not read the checks: 502" });
  });
});

describe("the GitHub readers", () => {
  it("reads the required contexts from the rules, once each", () => {
    const rules = [
      { type: "deletion" },
      { type: "required_status_checks", parameters: { required_status_checks: [{ context: "verify" }, { context: "conventions" }] } },
      { type: "required_status_checks", parameters: { required_status_checks: [{ context: "verify" }] } },
    ];
    assert.deepEqual(toRequiredContexts(rules), ["verify", "conventions"]);
    assert.deepEqual(toRequiredContexts([{ type: "deletion" }]), []);
  });

  it("maps check runs: success passes, a skipped draft run does not, the newest run of a name wins", () => {
    const runs = [
      { id: 1, name: "verify", status: "completed", conclusion: "skipped" },
      { id: 2, name: "conventions", status: "completed", conclusion: "success" },
      { id: 3, name: "lint", status: "in_progress", conclusion: null },
      { id: 4, name: "test", status: "completed", conclusion: "failure" },
      { id: 5, name: "old", status: "completed", conclusion: "failure" },
      { id: 6, name: "old", status: "completed", conclusion: "success" },
    ];
    assert.deepEqual(toCheckStates(runs, []), { verify: "pending", conventions: "pass", lint: "pending", test: "fail", old: "pass" });
  });

  it("maps commit statuses under their context", () => {
    assert.deepEqual(toCheckStates([], [{ context: "ci/x", state: "success" }, { context: "ci/y", state: "pending" }, { context: "ci/z", state: "error" }]), { "ci/x": "pass", "ci/y": "pending", "ci/z": "fail" });
  });
});
