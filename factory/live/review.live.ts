// The live reviewer run. On demand only: it spends real money, one run per routed reviewer.
// It is not under factory/test, so `npm test` and CI never run it.
//
//   REVIEW_LIVE_ISSUE=<n> node factory/live/review.live.ts
//
// The job for <n> must already be in `review` (past the gate), with a pushed branch. Prints each reviewer's
// verdict, cost and turns, which is what docs/reviewers.md says to record before re-setting the caps.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { lensOf } from "../src/review.ts";
import { reviewersOf } from "../src/route.ts";
import { jobId, loadConfig, mainRoot, readJob } from "../src/store.ts";

const n = Number(process.env["REVIEW_LIVE_ISSUE"]);
assert.ok(Number.isInteger(n) && n > 0, "set REVIEW_LIVE_ISSUE to an issue number whose job is in review");

const root = mainRoot();
const before = readJob(root, jobId(n));
assert.equal(before.stage, "review", `${jobId(n)} is in ${before.stage}, not review`);
assert.ok(before.risk !== null, "the job has no risk");

const run = spawnSync(process.execPath, [path.join(root, "factory/bin/job.ts"), "review-run", String(n)], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
process.stdout.write(run.stdout);
process.stderr.write(run.stderr);

const after = readJob(root, jobId(n));
// The run may have moved the job to its next round, so the record of the round it reviewed is read.
const routed = reviewersOf({ ...after, round: before.round }, loadConfig(root));
assert.ok(routed !== null && after.routes.some((r) => r.round === before.round), "the run recorded no reviewers for its round");
const dir = path.join(root, "factory/jobs", jobId(n));
for (const name of routed) {
  const mine = after.verdicts.filter((v) => v.agent === name && v.round === before.round).at(-1);
  assert.ok(mine, `${name} recorded no verdict`);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, mine.raw ?? ""), "utf8")) as Record<string, unknown>;
  console.log(JSON.stringify({ reviewer: name, verdict: mine.verdict, costUsd: mine.costUsd ?? null, turns: raw["num_turns"] ?? null }));
  const file = fs.readFileSync(path.join(dir, `round-${before.round}`, `review-${lensOf(name)}.md`), "utf8");
  assert.match(file, /^VERDICT: (APPROVE|CHANGES|REJECT|ESCALATE)\n/, `${name} review file`);
}
console.log(JSON.stringify({ stage: after.stage }));
