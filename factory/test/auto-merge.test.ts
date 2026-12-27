// autoMerge needs a check marked as the tests (#208). Without one a person merges, at every place that asks.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import { loadJobConfig } from "../src/auto-merge.ts";
import { acquireLock, releaseLock } from "../src/lock.ts";
import { mergeRefusal, reconcileJob, runMerge, type MergeDeps } from "../src/merge.ts";
import { planQueue } from "../src/queue.ts";
import { ChecksSchema, type Job } from "../src/schemas.ts";
import { recordVerdict } from "../src/stages.ts";
import { createJob, loadChecks, loadConfig, newJob } from "../src/store.ts";

const bin = path.resolve(import.meta.dirname, "../bin/job.ts");
const starter = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../config.json"), "utf8"));
const now = new Date("2026-12-27T00:00:00Z");

const check = (over: object = {}) => ({ name: "test", command: "npm test", timeoutSeconds: 1, ...over });
const checksJson = (...checks: object[]) => JSON.stringify({ schemaVersion: 1, checks });
const MARKED = checksJson(check({ name: "typecheck" }), check({ runsTests: true }));
const UNMARKED = checksJson(check());

const approved = (over: Partial<Job> = {}): Job => recordVerdict({ ...newJob(7, ["docs"], now, "t"), stage: "approve", risk: "low", pr: 12, ...over }, "approver", "APPROVE", now);

/** A repo with an approved job, and its checks.json as given (null: none). */
function repo(checks: string | null, autoMerge = true): string {
  const root = tempDir("auto-merge-");
  fs.mkdirSync(path.join(root, "factory"));
  fs.writeFileSync(path.join(root, "factory/config.json"), JSON.stringify({ ...starter, autoMerge }));
  if (checks !== null) fs.writeFileSync(path.join(root, "factory/checks.json"), checks);
  createJob(root, approved());
  return root;
}
const run = (root: string, ...args: string[]) => spawnSync(process.execPath, [bin, ...args], { cwd: root, env: { ...process.env, FACTORY_ROOT: root }, encoding: "utf8" });
/** Git and GitHub, for a merge that must touch neither. */
const untouched = new Proxy({ checksMs: 0 } as MergeDeps, { get: (t, key) => (key in t ? t[key as keyof MergeDeps] : () => { throw new Error(`called ${String(key)}`); }) });
const jobText = (root: string) => fs.readFileSync(path.join(root, "factory/jobs/issue-7/job.json"), "utf8");

describe("autoMerge on, with no check marked as the tests", () => {
  it("`job merge` refuses, saying why and who merges, and nothing is moved", () => {
    const root = repo(UNMARKED);
    const before = jobText(root);
    const r = runMerge(root, 7, loadJobConfig(root), untouched, now);
    assert.deepEqual(r, { ok: false, reason: 'no check in factory/checks.json is marked as the tests ("runsTests": true): a person merges PR #12, then `job reconcile 7`' });
    assert.equal(jobText(root), before);
  });

  it("the job cannot be moved to merging by hand either", () => {
    const root = repo(UNMARKED);
    const before = jobText(root);
    const r = run(root, "advance", "7", "merging");
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stderr, /marked as the tests/);
    assert.equal(jobText(root), before);
  });

  it("a job left in merging is refused with a way out that the stage rules allow", () => {
    const root = repo(UNMARKED);
    fs.writeFileSync(path.join(root, "factory/jobs/issue-7/job.json"), JSON.stringify(approved({ stage: "merging" })));
    // A merge that is still running is told apart by its lock: no way out is offered then.
    const lock = path.join(root, "factory/jobs/issue-7/merge.lock");
    assert.equal(acquireLock(lock, now), null);
    const live = runMerge(root, 7, loadJobConfig(root), untouched, now);
    assert.ok(!live.ok && /merge\.lock/.test(live.reason) && !/needs-human/.test(live.reason), JSON.stringify(live));
    releaseLock(lock);
    const r = runMerge(root, 7, loadJobConfig(root), untouched, now);
    assert.match(r.ok ? "" : r.reason, /: run `job advance 7 needs-human`, then a person merges PR #12, then `job reconcile 7`$/);
    assert.equal(run(root, "advance", "7", "needs-human").status, 0);
    const deps = { prMergedAt: () => now.toISOString(), closeIssue: () => {}, removeLabel: () => {}, cleanup: () => [] };
    assert.deepEqual(reconcileJob(root, 7, loadJobConfig(root), deps, now), { closed: true, problems: [] });
  });

  it("the checks that are judged are the ones handed in, so a merge gates on what was judged", () => {
    const root = repo(UNMARKED);
    assert.equal(loadJobConfig(root, ChecksSchema.parse(JSON.parse(MARKED))).autoMerge, true);
    assert.equal(loadJobConfig(root, null).autoMerge, false);
  });

  it("a mark set to false is none", () => {
    assert.equal(loadJobConfig(repo(checksJson(check({ runsTests: false })))).autoMerge, false);
  });

  it("the queue lists the approved job as a person's to merge, with the reason, and it holds no slot", () => {
    const rows = planQueue({
      issues: [7, 8, 9].map((number) => ({ number, title: "t", labels: ["surface:docs"] })), jobs: [approved()], config: loadJobConfig(repo(UNMARKED)),
      roles: new Set(["intake", "builder", "reviewer", "approver"] as const), replied: () => false, prMerged: () => false,
    });
    assert.deepEqual(rows.map((r) => `${r.action}:${r.issue}`), ["new:8", "new:9", "wait:7"]);
    assert.match(rows[2]!.note, /^merge PR #12, then run job reconcile 7 \(.*marked as the tests/);
  });

  it("a checks.json that is missing or cannot be read has no mark, and breaks no command that does not need it", () => {
    for (const text of [null, "{", checksJson()]) {
      const root = repo(text);
      const c = loadJobConfig(root);
      assert.equal(c.autoMerge, false, String(text));
      assert.match(mergeRefusal(approved(), c) ?? "", /factory\/checks\.json is missing or not a valid list of checks/);
      assert.equal(run(root, "show", "7").status, 0);
    }
  });
});

describe("autoMerge with a marked check, or off", () => {
  it("with a marked check the job may merge", () => {
    const c = loadJobConfig(repo(MARKED));
    assert.equal(c.autoMerge, true);
    assert.equal(mergeRefusal(approved(), c), null);
  });

  it("off stays off, and that is the reason given, marked or not", () => {
    for (const checks of [MARKED, UNMARKED, null]) {
      const c = loadJobConfig(repo(checks, false));
      assert.equal(c.autoMerge, false);
      assert.match(mergeRefusal(approved(), c) ?? "", /^autoMerge is off/);
    }
  });

  it("a checks.json from before the mark still loads, and the declared setting is left as it is", () => {
    const root = repo(UNMARKED);
    assert.deepEqual(loadChecks(root), ChecksSchema.parse(JSON.parse(UNMARKED)));
    assert.equal(loadConfig(root).autoMerge, true, "the doctor judges what the file says");
  });
});
