// The live approver run. On demand only: it spends real money. It is not under factory/test, so
// `npm test` and CI never run it.
//
//   APPROVE_LIVE_ISSUE=<n> node factory/live/approve.live.ts
//
// The job for <n> must already be in `approve` (every routed review in). Prints the verdict, cost and
// turns, which is what docs/approver.md says to record before re-setting the caps.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { decisionFile } from "../src/approve.ts";
import { jobId, mainRoot, readJob } from "../src/store.ts";

const n = Number(process.env["APPROVE_LIVE_ISSUE"]);
assert.ok(Number.isInteger(n) && n > 0, "set APPROVE_LIVE_ISSUE to an issue number whose job is in approve");

const root = mainRoot();
const before = readJob(root, jobId(n));
assert.equal(before.stage, "approve", `${jobId(n)} is in ${before.stage}, not approve`);

const run = spawnSync(process.execPath, [path.join(root, "factory/bin/job.ts"), "approve-run", String(n)], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
process.stdout.write(run.stdout);
process.stderr.write(run.stderr);

const after = readJob(root, jobId(n));
const dir = path.join(root, "factory/jobs", jobId(n));
const mine = after.verdicts.filter((v) => v.agent === "approver" && v.round === before.round).at(-1);
assert.ok(mine, "the approver recorded no verdict");
const raw = JSON.parse(fs.readFileSync(path.join(dir, mine.raw ?? ""), "utf8")) as Record<string, unknown>;
console.log(JSON.stringify({ verdict: mine.verdict, costUsd: mine.costUsd ?? null, turns: raw["num_turns"] ?? null, stage: after.stage }));
assert.match(fs.readFileSync(path.join(dir, decisionFile(before.round)), "utf8"), /^VERDICT: (APPROVE|ESCALATE)\n/, "decision.md");
