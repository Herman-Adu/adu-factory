// Pins what `claude -p` really returns when a cap is hit (docs/probes/caps.md, Claude Code 2.1.335).
// The fixtures are the observed result objects, trimmed of ids and usage. Both must be rejected.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { acceptRun, recordIntake } from "../src/intake-result.ts";
import { ConfigSchema } from "../src/schemas.ts";
import { transition } from "../src/stages.ts";
import { createJob, newJob, readJob } from "../src/store.ts";

const config = ConfigSchema.parse(JSON.parse(fs.readFileSync(new URL("../config.json", import.meta.url), "utf8")));
const now = new Date("2026-12-03T00:00:00Z");
const fixture = (name: string) => JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

const caps = [
  { file: "cap-max-turns.json", subtype: "error_max_turns", terminal_reason: "max_turns", num_turns: 2 },
  { file: "cap-max-budget.json", subtype: "error_max_budget_usd", terminal_reason: "budget_exhausted", num_turns: 1 },
];

for (const c of caps) {
  describe(`a ${c.subtype} result`, () => {
    const run = fixture(c.file);
    it("has the observed shape", () => {
      assert.equal(run.type, "result");
      assert.equal(run.subtype, c.subtype);
      assert.equal(run.is_error, true);
      assert.equal(run.terminal_reason, c.terminal_reason);
      assert.equal(run.num_turns, c.num_turns);
      assert.equal(typeof run.total_cost_usd, "number");
      assert.ok(!("structured_output" in run), "a cap hit carries no structured_output");
    });
    it("is rejected by acceptRun", () => assert.equal(acceptRun(run, config).ok, false));
    it("is rejected even if someone adds a valid output to it", () => {
      const out = { verdict: "PROCEED", risk: "low", surface: "docs", questions: [], reason: "x", injection_suspected: false };
      assert.equal(acceptRun({ ...run, structured_output: out }, config).ok, false);
    });
    it("records nothing on the job", () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "factory-"));
      const job = transition(newJob(31, "docs", now, "t"), "intake", config, "t", now);
      createJob(root, job);
      const r = recordIntake(root, 31, run, config, now);
      assert.equal(r.recorded, false);
      assert.deepEqual(readJob(root, "issue-31"), job);
    });
  });
}

describe("the json output of `claude -p`", () => {
  it("an event array (seen with --output-format json) is not a run result: the caller passes its last `result` element", () => {
    assert.equal(acceptRun([fixture("cap-max-turns.json")], config).ok, false);
  });
});
