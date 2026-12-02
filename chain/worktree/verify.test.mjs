import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "../test-kit.mjs";

import { runVerify } from "./verify.mjs";

let dir;
let marker;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-"));
  marker = path.join(dir, "verify.json");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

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
  it("a repo with only typecheck and test passes, and records the head it verified", () => {
    const { calls, runStep } = fakeRunner();
    const res = runVerify({ steps: ["typecheck", "test"], env: {}, runStep, marker, head: "abc123", log: quiet });
    expect(res).toEqual({ ok: true, status: 0 });
    expect(calls.map((c) => c.name)).toEqual(["typecheck", "test"]);
    expect(JSON.parse(fs.readFileSync(marker, "utf8"))).toEqual({ sha: "abc123" });
  });

  it("a failed rerun at the same head clears the earlier success", () => {
    fs.writeFileSync(marker, JSON.stringify({ sha: "abc123" }));
    const { runStep } = fakeRunner({ build: 1 });
    runVerify({ steps: ["typecheck", "build"], env: {}, runStep, marker, head: "abc123", log: quiet });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("a step killed by a signal (null status) is a failure, never exit 0", () => {
    const res = runVerify({ steps: ["test"], env: {}, runStep: () => null, marker, head: "abc123", log: quiet });
    expect(res).toEqual({ ok: false, status: 1, failed: "test" });
  });

  it("the configured env reaches every step", () => {
    const { calls, runStep } = fakeRunner();
    runVerify({ steps: ["build", "boot-check"], env: { CONTENT_SOURCE: "local" }, runStep, marker, head: "abc123", log: quiet });
    expect(calls.map((c) => c.env)).toEqual([{ CONTENT_SOURCE: "local" }, { CONTENT_SOURCE: "local" }]);
  });

  it("a failing step stops the run, is named, passes its status on, and leaves no pass record", () => {
    const { calls, runStep } = fakeRunner({ test: 7 });
    const out = [];
    const res = runVerify({ steps: ["typecheck", "test", "build"], env: {}, runStep, marker, head: "abc123", log: quiet, logError: (m) => out.push(m) });
    expect(res).toEqual({ ok: false, status: 7, failed: "test" });
    expect(calls.map((c) => c.name)).toEqual(["typecheck", "test"]);
    expect(fs.existsSync(marker)).toBe(false);
    expect(out.join("\n")).toContain("verify FAILED at step: test");
  });
});
