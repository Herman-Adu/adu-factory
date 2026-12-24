// The wait for required checks, with a fake clock and no sleeping: no network, no real time.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

import { cancelledRunIds, toCheckStates, toRequiredContexts } from "../src/github.ts";
import { CHECKS_INTERVAL_MS, CHECKS_TIMEOUT_MS, waitForChecks, type CheckState } from "../src/merge-checks.ts";

// Through require, as chain.test.ts does: the chain ships plain .mjs with no types.
const { checksVerdict } = createRequire(import.meta.url)("../../chain/worktree/checks.mjs") as {
  checksVerdict: (runs: object[], afterId?: number) => { state: string; reason: string };
};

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

describe("waitForChecks: a cancelled check", () => {
  it("is re-run once, then merges when the re-run is green", () => {
    const f = fake(["verify"], [{ verify: "cancelled" }, { verify: "pending" }, { verify: "pass" }]);
    const reruns: string[][] = [];
    assert.deepEqual(waitForChecks({ ...f.deps, rerun: (c) => { reruns.push(c); } }), { ok: true });
    assert.deepEqual(reruns, [["verify"]]);
  });

  it("is re-run only once: cancelled again is not re-run again, and the wait ends at the cap", () => {
    const f = fake(["verify"], [{ verify: "cancelled" }]);
    let n = 0;
    const r = waitForChecks({ ...f.deps, rerun: () => { n++; } });
    assert.equal(n, 1);
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.reason, /cancelled again after one re-run: verify/);
  });

  it("a failure after the re-run still stops with the check named", () => {
    const f = fake(["verify"], [{ verify: "cancelled" }, { verify: "fail" }]);
    assert.deepEqual(waitForChecks({ ...f.deps, rerun: () => {} }), { ok: false, reason: "required check failed: verify" });
  });

  it("a rerun that throws is a reason, not a crash", () => {
    const f = fake(["verify"], [{ verify: "cancelled" }]);
    const r = waitForChecks({ ...f.deps, rerun: () => { throw new Error("403"); } });
    assert.match(r.ok ? "" : r.reason, /could not re-run the cancelled check: 403/);
  });

  it("without a rerun dep, cancelled fails at once", () => {
    const f = fake(["verify"], [{ verify: "cancelled" }]);
    assert.deepEqual(waitForChecks(f.deps), { ok: false, reason: "required check cancelled: verify" });
  });
});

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

  it("maps a cancelled run to cancelled, and a skipped run never hides a real run of the same name", () => {
    const runs = [
      { id: 1, name: "verify", status: "completed", conclusion: "cancelled" },
      { id: 2, name: "verify", status: "completed", conclusion: "skipped" },
      { id: 3, name: "conventions", status: "completed", conclusion: "cancelled" },
    ];
    assert.deepEqual(toCheckStates(runs, []), { verify: "cancelled", conventions: "cancelled" });
  });

  it("picks the same deciding run as finish does, for every pair of rows, listed either way round", () => {
    const rows = [
      { status: "completed", conclusion: "success" },
      { status: "completed", conclusion: "failure" },
      { status: "completed", conclusion: "cancelled" },
      { status: "completed", conclusion: "skipped" },
      { status: "in_progress", conclusion: null },
    ];
    // Two verdicts differ on purpose: finish has no re-run, so a cancelled check fails there, and it takes
    // only `success`, so `neutral` (a pass here) is left out of the rows.
    const asFinish: Record<CheckState, string> = { pass: "ok", pending: "wait", fail: "fail", cancelled: "fail" };
    const conventions = { id: 9, name: "conventions", status: "completed", conclusion: "success" };
    for (const older of rows) for (const newer of rows) {
      const verify = [{ id: 1, name: "verify", ...older }, { id: 2, name: "verify", ...newer }];
      const ours = toCheckStates(verify, [])["verify"] as CheckState;
      const label = `${older.conclusion} then ${newer.conclusion}`;
      assert.equal(toCheckStates(verify.toReversed(), [])["verify"], ours, `${label}, reversed`);
      assert.equal(checksVerdict([...verify, conventions]).state, asFinish[ours], label);
      assert.equal(checksVerdict([conventions, ...verify.toReversed()]).state, asFinish[ours], `${label}, reversed`);
    }
  });

  it("finds the workflow run behind each cancelled required check, once", () => {
    const u = (id: number) => `https://github.com/o/r/actions/runs/${id}/job/9`;
    const runs = [
      { name: "verify", conclusion: "cancelled", details_url: u(50) },
      { name: "verify", conclusion: "cancelled", details_url: u(50) },
      { name: "conventions", conclusion: "success", details_url: u(51) },
      { name: "other", conclusion: "cancelled", details_url: u(52) },
      { name: "verify", conclusion: "cancelled", details_url: "https://example.com/none" },
    ];
    assert.deepEqual(cancelledRunIds(runs, ["verify", "conventions"]), ["50"]);
  });

  it("maps commit statuses under their context", () => {
    assert.deepEqual(toCheckStates([], [{ context: "ci/x", state: "success" }, { context: "ci/y", state: "pending" }, { context: "ci/z", state: "error" }]), { "ci/x": "pass", "ci/y": "pending", "ci/z": "fail" });
  });
});
