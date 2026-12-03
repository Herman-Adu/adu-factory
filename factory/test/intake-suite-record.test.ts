// A PR that changes intake.agent.md must cite a suite result for the file's current sha256.
// docs/intake-suite.md records each live run with the agent hash it ran against; this fails
// until the current hash appears there, so an edit cannot merge without a fresh run.
import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { hashAgentsDir } from "../src/agents.ts";

describe("docs/intake-suite.md", () => {
  it("records a suite run for the current sha256 of intake.agent.md", () => {
    const dir = new URL("../agents/", import.meta.url);
    const hash = hashAgentsDir(fileURLToPath(dir))["intake.agent.md"];
    const doc = fs.readFileSync(new URL("../../docs/intake-suite.md", import.meta.url), "utf8");
    assert.ok(doc.includes("Agent sha256 `" + hash + "`"), `docs/intake-suite.md has no "Agent sha256" line for intake.agent.md sha256 ${hash}: run node factory/bin/intake-suite.ts and record it`);
  });
});
