import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MIN_CLAUDE_VERSION, installClaudeVerdict } from "../src/claude-version.ts";
import { launchAgent } from "../src/launch.ts";

/** A launcher whose `claude --version` answers `output` (null = binary missing) and which counts spawns. */
function setup(output: string | null) {
  let spawned = 0;
  const deps = {
    readVersion: () => output,
    spawn: () => {
      spawned++;
      return { exitCode: 0 };
    },
  };
  return { deps, spawned: () => spawned };
}

describe("launchAgent", () => {
  it("refuses a missing claude, and never spawns", () => {
    const s = setup(null);
    const r = launchAgent(s.deps);
    assert.equal(r.launched, false);
    assert.ok(!r.launched && r.message.includes(MIN_CLAUDE_VERSION) && /not found/.test(r.message));
    assert.equal(s.spawned(), 0);
  });

  it("refuses a too-old claude, naming the version found and the version needed", () => {
    const s = setup("2.1.280 (Claude Code)");
    const r = launchAgent(s.deps);
    assert.ok(!r.launched && r.message.includes("2.1.280") && r.message.includes(MIN_CLAUDE_VERSION));
    assert.equal(s.spawned(), 0);
  });

  it("refuses output it cannot read a version from, and never spawns", () => {
    const s = setup("garbage");
    assert.equal(launchAgent(s.deps).launched, false);
    assert.equal(s.spawned(), 0);
  });

  it("launches on exactly the minimum", () => {
    const s = setup(`${MIN_CLAUDE_VERSION} (Claude Code)`);
    assert.deepEqual(launchAgent(s.deps), { launched: true, exitCode: 0 });
    assert.equal(s.spawned(), 1);
  });

  it("launches on a newer claude", () => {
    const s = setup("2.2.0 (Claude Code)");
    assert.equal(launchAgent(s.deps).launched, true);
    assert.equal(s.spawned(), 1);
  });

  it("checks the version before every launch, not once", () => {
    let reads = 0;
    const deps = { readVersion: () => (reads++ === 0 ? `${MIN_CLAUDE_VERSION}` : "2.0.0"), spawn: () => ({ exitCode: 0 }) };
    assert.equal(launchAgent(deps).launched, true);
    assert.equal(launchAgent(deps).launched, false);
  });
});

describe("installClaudeVerdict", () => {
  // The launch check (launchAgent) is the authoritative one: install only copies files and CI may
  // have no Claude Code, so a missing `claude` warns here and never fails.
  it("only warns when claude is missing", () => {
    const v = installClaudeVerdict(null);
    assert.equal(v.fail, undefined);
    assert.ok(v.warn?.includes(MIN_CLAUDE_VERSION));
  });
  it("refuses a version below the minimum", () => {
    assert.ok(installClaudeVerdict("2.1.1").fail?.includes(MIN_CLAUDE_VERSION));
  });
  it("accepts the minimum", () => {
    const v = installClaudeVerdict(MIN_CLAUDE_VERSION);
    assert.equal(v.fail, undefined);
    assert.equal(v.warn, undefined);
    assert.ok(v.info?.includes(MIN_CLAUDE_VERSION));
  });
});
