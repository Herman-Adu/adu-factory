import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MIN_CLAUDE_VERSION, checkClaudeVersion, parseClaudeVersion } from "../src/claude-version.ts";

describe("parseClaudeVersion", () => {
  it("reads the version from `claude --version` output", () => {
    assert.deepEqual(parseClaudeVersion("2.1.333 (Claude Code)\n"), [2, 1, 333]);
  });
  it("reads a bare version", () => {
    assert.deepEqual(parseClaudeVersion("2.1.281"), [2, 1, 281]);
  });
  it("returns null for output with no version", () => {
    assert.equal(parseClaudeVersion(""), null);
    assert.equal(parseClaudeVersion("command not found"), null);
  });
  it("does not read a version out of the middle of other text", () => {
    assert.equal(parseClaudeVersion("node v22.1.0"), null);
  });
});

describe("checkClaudeVersion", () => {
  it("accepts the minimum exactly", () => {
    assert.deepEqual(checkClaudeVersion(`${MIN_CLAUDE_VERSION} (Claude Code)`), { ok: true, version: MIN_CLAUDE_VERSION });
  });
  it("accepts a newer patch, minor and major", () => {
    for (const v of ["2.1.282", "2.2.0", "3.0.0"]) assert.equal(checkClaudeVersion(`${v} (Claude Code)`).ok, true, v);
  });
  it("refuses an older patch, minor and major, naming both versions", () => {
    for (const v of ["2.1.280", "2.0.999", "1.9.9"]) {
      const r = checkClaudeVersion(`${v} (Claude Code)`);
      assert.equal(r.ok, false, v);
      assert.ok(!r.ok && r.message.includes(v) && r.message.includes(MIN_CLAUDE_VERSION), v);
    }
  });
  it("compares numerically, not as text", () => {
    assert.equal(checkClaudeVersion("2.1.1000").ok, true);
    assert.equal(checkClaudeVersion("2.1.99").ok, false);
  });
  it("refuses output it cannot parse, and says so", () => {
    const r = checkClaudeVersion("something unexpected");
    assert.equal(r.ok, false);
    assert.ok(!r.ok && r.message.includes("could not read"));
  });
  it("honours an explicit minimum", () => {
    assert.equal(checkClaudeVersion("1.0.0", [1, 0, 0]).ok, true);
    assert.equal(checkClaudeVersion("0.9.0", [1, 0, 0]).ok, false);
  });
});

describe("MIN_CLAUDE_VERSION", () => {
  it("is the highest gate the launch flags need, 2.1.281 for the --agents file form", () => {
    assert.equal(MIN_CLAUDE_VERSION, "2.1.281");
  });
});
