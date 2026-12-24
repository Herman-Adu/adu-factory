import { describe, expect, it } from "../test-kit.mjs";

import { checksVerdict } from "./checks.mjs";

let id = 0;
const run = (name, conclusion, status = "completed") => ({ id: (id += 1), name, status, conclusion });
const conventions = () => run("conventions", "success");

describe("checksVerdict", () => {
  it("ignores runs up to afterId: an earlier success is not the ready transition's run", () => {
    const old = [run("verify", "success"), conventions()];
    const cutoff = Math.max(...old.map((r) => r.id));
    expect(checksVerdict(old, cutoff)).toMatchObject({ state: "wait", reason: "no verify run yet" });
    expect(checksVerdict([...old, run("verify", "success")], cutoff)).toMatchObject({ state: "ok" }); // conventions does not rerun on ready
  });

  it("passes when verify and conventions both succeeded", () => {
    expect(checksVerdict([run("verify", "success"), conventions()])).toMatchObject({ state: "ok" });
  });

  it("a verify skipped on the draft is not a pass: keep waiting", () => {
    const v = checksVerdict([run("verify", "skipped"), conventions()]);
    expect(v.state).toBe("wait");
    expect(v.reason).toMatch(/verify was skipped/);
  });

  it("reads the run started by marking the PR ready, not the older skipped row, in any order", () => {
    const skipped = run("verify", "skipped");
    const running = run("verify", null, "in_progress");
    const c = conventions();
    expect(checksVerdict([running, skipped, c]).state).toBe("wait");
    expect(checksVerdict([{ ...running, status: "completed", conclusion: "success" }, skipped, c]).state).toBe("ok");
  });

  it("a skipped draft row with the higher id never hides the real run", () => {
    // Seen live: a PR marked ready seconds after it opened got its draft row created after the real run's.
    const c = conventions();
    for (const [real, state, reason] of [
      [["success"], "ok", "verify passed; conventions passed"],
      [[null, "in_progress"], "wait", "verify is in_progress"],
      [["failure"], "fail", "verify concluded failure"],
      [["cancelled"], "fail", "verify concluded cancelled"],
    ]) {
      expect(checksVerdict([run("verify", ...real), run("verify", "skipped"), c])).toMatchObject({ state, reason });
    }
  });

  it("a late skipped row does not bring back a success from before the ready transition", () => {
    const old = run("verify", "success");
    expect(checksVerdict([old, conventions(), run("verify", "skipped")], old.id).state).toBe("wait");
  });

  it("a newer run outranks an older success", () => {
    expect(checksVerdict([run("verify", "success"), run("verify", null, "queued"), conventions()]).state).toBe("wait");
  });

  it("a missing check is waited for, never passed", () => {
    const v = checksVerdict([conventions()]);
    expect(v.state).toBe("wait");
    expect(v.reason).toMatch(/no verify run/);
  });

  it.each(["failure", "cancelled", "timed_out", "neutral", "action_required"])("a %s verify fails", (conclusion) => {
    const v = checksVerdict([run("verify", conclusion), conventions()]);
    expect(v.state).toBe("fail");
    expect(v.reason).toContain(conclusion);
  });

  it("a failure is reported even while the other check is still running", () => {
    expect(checksVerdict([run("verify", null, "queued"), run("conventions", "failure")]).state).toBe("fail");
  });
});
