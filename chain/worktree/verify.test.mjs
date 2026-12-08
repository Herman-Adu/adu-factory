import { describe, expect, it } from "../test-kit.mjs";

import { runVerify } from "./verify.mjs";

// A runner that records what it was asked to run and fails the named steps.
function fakeRunner(failing = {}) {
  const calls = [];
  const runStep = (name, env) => {
    calls.push({ name, env });
    return failing[name] ?? 0;
  };
  return { calls, runStep };
}
const quiet = () => {};

describe("runVerify", () => {
  it("a repo with only typecheck and test runs both in order and passes", () => {
    const { calls, runStep } = fakeRunner();
    const res = runVerify({ steps: ["typecheck", "test"], env: {}, runStep, log: quiet });
    expect(res).toEqual({ ok: true, status: 0 });
    expect(calls.map((c) => c.name)).toEqual(["typecheck", "test"]);
  });

  it("a step killed by a signal (null status) is a failure, never exit 0", () => {
    const res = runVerify({ steps: ["test"], env: {}, runStep: () => null, log: quiet });
    expect(res).toEqual({ ok: false, status: 1, failed: "test" });
  });

  it("the configured env reaches every step", () => {
    const { calls, runStep } = fakeRunner();
    runVerify({ steps: ["build", "boot-check"], env: { CONTENT_SOURCE: "local" }, runStep, log: quiet });
    expect(calls.map((c) => c.env)).toEqual([{ CONTENT_SOURCE: "local" }, { CONTENT_SOURCE: "local" }]);
  });

  it("a failing step stops the run, is named, and passes its status on", () => {
    const { calls, runStep } = fakeRunner({ test: 7 });
    const out = [];
    const res = runVerify({ steps: ["typecheck", "test", "build"], env: {}, runStep, log: quiet, logError: (m) => out.push(m) });
    expect(res).toEqual({ ok: false, status: 7, failed: "test" });
    expect(calls.map((c) => c.name)).toEqual(["typecheck", "test"]);
    expect(out.join("\n")).toContain("verify FAILED at step: test");
  });
});
