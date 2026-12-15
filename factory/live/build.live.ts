// The live builder run. On demand only: it spends real money and opens a real draft PR.
// It is not under factory/test, so `npm test` and CI never run it.
//
//   BUILD_LIVE_ISSUE=<n> node factory/live/build.live.ts
//
// The job for <n> must already be in `build` (past intake). Prints the outcome, the cost and the
// turns, which is what docs/build-agent.md says to record before re-setting the caps.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { jobId, mainRoot, readJob } from "../src/store.ts";

const n = Number(process.env["BUILD_LIVE_ISSUE"]);
assert.ok(Number.isInteger(n) && n > 0, "set BUILD_LIVE_ISSUE to an issue number whose job is in build");

const root = mainRoot();
const before = readJob(root, jobId(n));
assert.equal(before.stage, "build", `${jobId(n)} is in ${before.stage}, not build`);

const run = spawnSync(process.execPath, [path.join(root, "factory/bin/job.ts"), "build-run", String(n)], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
process.stdout.write(run.stdout);
process.stderr.write(run.stderr);

const after = readJob(root, jobId(n));
const mine = after.verdicts.filter((v) => v.agent === "builder" && v.round === after.round).at(-1);
assert.ok(mine, "the run recorded no builder verdict");
const raw = JSON.parse(fs.readFileSync(path.join(root, "factory/jobs", jobId(n), mine.raw ?? "build-raw.json"), "utf8")) as Record<string, unknown>;
console.log(JSON.stringify({ stage: after.stage, verdict: mine.verdict, costUsd: mine.costUsd ?? null, turns: raw["num_turns"] ?? null, pr: after.pr }));

const report = fs.readFileSync(path.join(root, "factory/jobs", jobId(n), "build.md"), "utf8");
assert.match(report, /^STATUS: (READY|BLOCKED)\n/, "build.md first line");
if (mine.verdict === "PROCEED") {
  assert.equal(after.stage, "gate", "a READY run with a clean world must reach the gate");
  assert.ok(after.pr !== null, "a draft PR number is recorded");
}
