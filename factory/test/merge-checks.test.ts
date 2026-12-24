// The wait for required checks, with a fake clock and no sleeping: no network, no real time.
// Which verdict a set of checks gets is the chain's reader, tested in chain/worktree/checks.test.mjs.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ChecksVerdict } from "../../scripts/worktree/checks.mjs";
import { cancelledRunIds } from "../src/github.ts";
import { CHECKS_INTERVAL_MS, CHECKS_TIMEOUT_MS, MAX_FAILED_READS, waitForChecks } from "../src/merge-checks.ts";

const pass: ChecksVerdict = { state: "ok", reason: "verify passed", names: ["verify"] };
const running: ChecksVerdict = { state: "wait", reason: "verify is in_progress", names: ["verify"] };
const failed: ChecksVerdict = { state: "fail", reason: "verify concluded failure", names: ["verify"] };
const cancelled: ChecksVerdict = { state: "cancelled", reason: "verify concluded cancelled", names: ["verify"] };

/** A clock that only moves when `sleep` is called, and a script of what each read returns. */
function fake(...script: ChecksVerdict[]) {
  let t = 0;
  let reads = 0;
  return {
    deps: {
      read: () => script[Math.min(reads++, script.length - 1)] as ChecksVerdict,
      sleep: (ms: number) => { t += ms; },
      now: () => t,
    },
    reads: () => reads,
    elapsed: () => t,
  };
}

describe("waitForChecks: a cancelled check", () => {
  it("is re-run once, then merges when the re-run is green", () => {
    const reruns: string[][] = [];
    assert.deepEqual(waitForChecks({ ...fake(cancelled, running, pass).deps, rerun: (c) => { reruns.push(c); } }), { ok: true });
    assert.deepEqual(reruns, [["verify"]]);
  });

  it("is re-run only once: cancelled again is not re-run again, and the wait ends at the cap", () => {
    let n = 0;
    const r = waitForChecks({ ...fake(cancelled).deps, rerun: () => { n++; } });
    assert.equal(n, 1);
    assert.match(r.ok ? "" : r.reason, /did not pass within 600s \(after one re-run: verify concluded cancelled\)/);
  });

  it("a failure after the re-run still stops with the check named", () => {
    assert.deepEqual(waitForChecks({ ...fake(cancelled, failed).deps, rerun: () => {} }), { ok: false, reason: "the required checks did not pass: verify concluded failure" });
  });

  it("a rerun that throws is a reason, not a crash", () => {
    const r = waitForChecks({ ...fake(cancelled).deps, rerun: () => { throw new Error("403"); } });
    assert.match(r.ok ? "" : r.reason, /could not re-run the cancelled check: 403/);
  });

  it("without a rerun dep, cancelled fails at once", () => {
    assert.deepEqual(waitForChecks(fake(cancelled).deps), { ok: false, reason: "the required checks did not pass: verify concluded cancelled" });
  });
});

describe("waitForChecks", () => {
  it("polls while it must wait, then passes", () => {
    const f = fake(running, running, running, pass);
    assert.deepEqual(waitForChecks(f.deps), { ok: true });
    assert.equal(f.reads(), 4);
    assert.equal(f.elapsed(), 3 * CHECKS_INTERVAL_MS);
  });

  it("a failing check stops the wait at once", () => {
    const f = fake(running, failed, pass);
    assert.deepEqual(waitForChecks(f.deps), { ok: false, reason: "the required checks did not pass: verify concluded failure" });
    assert.equal(f.reads(), 2);
  });

  it("times out at the cap it is given, saying what it was waiting for", () => {
    const f = fake(running);
    assert.deepEqual(waitForChecks(f.deps, 30_000, 10_000), { ok: false, reason: "the required checks did not pass within 30s (verify is in_progress)" });
    assert.equal(f.elapsed(), 30_000);
  });

  it("the default cap is ten minutes", () => {
    const f = fake(running);
    waitForChecks(f.deps);
    assert.equal(f.elapsed(), CHECKS_TIMEOUT_MS);
    assert.equal(CHECKS_TIMEOUT_MS, 600_000);
  });

  /** Reads that fail `n` times before each one that works. */
  const flaky = (n: number, ...script: ChecksVerdict[]) => {
    const f = fake(...script);
    let left = n;
    let failures = 0;
    const read = () => {
      if (left-- > 0) { failures++; throw new Error("502"); }
      left = n;
      return f.deps.read();
    };
    return { deps: { ...f.deps, read }, failures: () => failures };
  };
  it("checks that cannot be read fail closed, after a few tries in a row", () => {
    const f = flaky(Infinity, pass);
    assert.deepEqual(waitForChecks(f.deps), { ok: false, reason: "could not read the checks: 502" });
    assert.equal(f.failures(), MAX_FAILED_READS);
  });
  it("a read that fails now and then does not end a long wait", () => {
    assert.deepEqual(waitForChecks(flaky(MAX_FAILED_READS - 1, running, running, pass).deps), { ok: true });
  });
});

describe("the workflow runs to re-run", () => {
  it("are those behind each cancelled required check, once", () => {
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
});
