// A job is created once. Re-running init or intake on an issue that already has a
// job must not replace it: that would discard its stage, verdicts, gate results and
// history, and bypass the stage machine.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import { JobExists, createJob, jobExists, newJob, nextAction, readJob, writeJob } from "../src/store.ts";

const bin = path.resolve(import.meta.dirname, "../bin/job.ts");
const config = path.resolve(import.meta.dirname, "../config.json");

function sandbox() {
  const root = tempDir("factory-");
  fs.mkdirSync(path.join(root, "factory"));
  fs.copyFileSync(config, path.join(root, "factory/config.json"));
  return root;
}
const run = (root: string, args: string[]) =>
  spawnSync(process.execPath, [bin, ...args], { env: { ...process.env, FACTORY_ROOT: root }, encoding: "utf8" });

const now = new Date("2026-12-01T00:00:00Z");

describe("createJob", () => {
  it("writes a new job", () => {
    const root = sandbox();
    assert.equal(jobExists(root, "issue-7"), false);
    createJob(root, newJob(7, ["contract"], now, "init"));
    assert.equal(jobExists(root, "issue-7"), true);
    assert.equal(readJob(root, "issue-7").stage, "queued");
  });

  it("refuses when a job exists, leaves it byte for byte, and points at resume", () => {
    const root = sandbox();
    createJob(root, newJob(7, ["contract"], now, "init"));
    const file = path.join(root, "factory/jobs/issue-7/job.json");
    const before = fs.readFileSync(file, "utf8");

    assert.throws(
      () => createJob(root, newJob(7, ["ui"], now, "intake")),
      (e: unknown) => e instanceof JobExists && /issue-7/.test(e.message) && /resume 7/.test(e.message),
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });

  it("refuses over a job that has moved on, and says which stage it is in", () => {
    const root = sandbox();
    const job = newJob(7, ["contract"], now, "init");
    writeJob(root, { ...job, stage: "rejected" });
    assert.throws(() => createJob(root, newJob(7, ["contract"], now, "init")), (e: unknown) => e instanceof JobExists && /rejected/.test(e.message));
    assert.equal(readJob(root, "issue-7").stage, "rejected");
  });

  it("leaves no temporary file behind, on success or on refusal", () => {
    const root = sandbox();
    createJob(root, newJob(7, ["contract"], now, "init"));
    assert.throws(() => createJob(root, newJob(7, ["contract"], now, "init")), JobExists);
    assert.deepEqual(fs.readdirSync(path.join(root, "factory/jobs/issue-7")), ["job.json"]);
  });
});

describe("a creator that died between link and cleanup", () => {
  // Its temp file stays hard-linked to job.json. A later process must never open
  // that name for writing, or the write truncates the saved job through the link.
  const leftover = (root: string) => {
    const file = path.join(root, "factory/jobs/issue-7/job.json");
    const stale = `${file}.${process.pid}.tmp`;
    fs.linkSync(file, stale);
    return { file, stale };
  };

  it("createJob refuses without touching the saved job, even when the PID is reused", () => {
    const root = sandbox();
    createJob(root, newJob(7, ["contract"], now, "init"));
    const { file, stale } = leftover(root);
    const before = fs.readFileSync(file, "utf8");

    assert.throws(() => createJob(root, newJob(7, ["ui"], now, "intake")), JobExists);
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.equal(fs.readFileSync(stale, "utf8"), before);
  });

  it("writeJob does not truncate the saved job through the leftover link", () => {
    const root = sandbox();
    createJob(root, newJob(7, ["contract"], now, "init"));
    const { file, stale } = leftover(root);
    const moved = { ...readJob(root, "issue-7"), stage: "intake" as const };

    writeJob(root, moved);
    assert.equal(readJob(root, "issue-7").stage, "intake");
    assert.equal(JSON.parse(fs.readFileSync(stale, "utf8")).stage, "queued", "the leftover still holds the old content, untouched");
    assert.ok(fs.existsSync(file));
  });
});

describe("resume guidance for a queued job", () => {
  it("names the supported continuation, not the intake command that now refuses", () => {
    const text = nextAction(newJob(7, ["contract"], now, "init"));
    assert.match(text, /advance 7 intake/);
    assert.doesNotMatch(text, /^run intake$/);
  });
});

describe("a job file that cannot be read", () => {
  it("intake still refuses with the existence message, before any network call", () => {
    const root = sandbox();
    fs.mkdirSync(path.join(root, "factory/jobs/issue-7"), { recursive: true });
    fs.writeFileSync(path.join(root, "factory/jobs/issue-7/job.json"), "{ not json");
    const r = run(root, ["intake", "7"]);
    assert.equal(r.status, 3);
    assert.match(r.stderr, /already exists/);
    assert.match(r.stderr, /remove factory\/jobs\/issue-7/);
  });
});

describe("job init", () => {
  it("a second init exits non-zero and does not touch the job", () => {
    const root = sandbox();
    assert.equal(run(root, ["init", "7", "contract"]).status, 0);
    assert.equal(run(root, ["advance", "7", "intake"]).status, 0);
    const file = path.join(root, "factory/jobs/issue-7/job.json");
    const before = fs.readFileSync(file, "utf8");

    const again = run(root, ["init", "7", "contract"]);
    assert.equal(again.status, 3);
    assert.match(again.stderr, /already exists/);
    assert.match(again.stderr, /resume 7/);
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.equal(readJob(root, "issue-7").stage, "intake");
  });
});

describe("job init", () => {
  it("takes several surfaces, and names what is wrong without talking of labels", () => {
    const root = sandbox();
    assert.equal(run(root, ["init", "7", "ui,security"]).status, 0);
    assert.deepEqual(readJob(root, "issue-7").surfaces, ["ui", "security"]);
    for (const args of [["init", "8"], ["init", "8", "nope"]]) {
      const r = run(root, args);
      assert.equal(r.status, 2);
      assert.match(r.stderr, /surface.*one of contract, ui/);
      assert.doesNotMatch(r.stderr, /label/);
    }
  });
});

describe("job schema lift", () => {
  const at = now.toISOString();
  /** A job file as version 4 wrote it: one `surface`, no `routes`. */
  const v4 = {
    schemaVersion: 4, issue: 7, stage: "review", round: 2, budgetStart: 1, surface: "ui", risk: "medium",
    history: [{ stage: "queued", at, by: "create" }], gate: null, verdicts: [{ agent: "reviewer-ui", round: 1, verdict: "CHANGES", at }], pr: 12,
    timings: { startedAt: at, updatedAt: at, finishedAt: null },
  };

  for (const schemaVersion of [2, 3, 4]) {
    it(`reads a version ${schemaVersion} job: its one surface becomes the list, and everything else is kept`, () => {
      const root = sandbox();
      fs.mkdirSync(path.join(root, "factory/jobs/issue-7"), { recursive: true });
      fs.writeFileSync(path.join(root, "factory/jobs/issue-7/job.json"), JSON.stringify({ ...v4, schemaVersion }));
      const { surface: _, ...rest } = v4;
      assert.deepEqual(readJob(root, "issue-7"), { ...rest, schemaVersion: 5, surfaces: ["ui"], routes: [] });
    });
  }

  it("refuses a job with no surface, or one named twice", () => {
    assert.throws(() => newJob(7, [], now, "t"), /surfaces/);
    assert.throws(() => newJob(7, ["ui", "ui"], now, "t"), /surfaces/);
  });
});
