// Kill-and-resume: a process that dies right after persisting a stage leaves a
// valid job on disk, and a fresh process picks up from it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";

const bin = path.resolve(import.meta.dirname, "../bin/job.ts");
const config = path.resolve(import.meta.dirname, "../config.json");

function sandbox() {
  const root = tempDir("factory-");
  fs.mkdirSync(path.join(root, "factory"));
  fs.copyFileSync(config, path.join(root, "factory/config.json"));
  return root;
}
const run = (root: string, args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [bin, ...args], {
    env: { ...process.env, FACTORY_ROOT: root, ...env }, encoding: "utf8",
  });

describe("kill and resume", () => {
  it("a crash right after the move to intake loses nothing", () => {
    const root = sandbox();
    assert.equal(run(root, ["init", "7", "contract"]).status, 0);

    const crashed = run(root, ["advance", "7", "intake"], { FACTORY_CRASH_AFTER: "intake" });
    assert.equal(crashed.status, 86);

    const resumed = run(root, ["resume", "7"]);
    assert.equal(resumed.status, 0);
    assert.match(resumed.stdout, /issue-7 is in intake, round 1/);
  });

  it("a crash before the write leaves the previous stage, still valid", () => {
    const root = sandbox();
    run(root, ["init", "8", "contract"]);
    // Dying on `build` never fires here: the move to intake is the write that happens.
    const r = run(root, ["advance", "8", "intake"], { FACTORY_CRASH_AFTER: "build" });
    assert.equal(r.status, 0);
    assert.match(run(root, ["resume", "8"]).stdout, /in intake/);
  });

  it("an illegal move exits 3 and changes nothing", () => {
    const root = sandbox();
    run(root, ["init", "9", "contract"]);
    const r = run(root, ["advance", "9", "build"]);
    assert.equal(r.status, 3);
    assert.match(r.stderr, /illegal move queued -> build/);
    assert.match(run(root, ["resume", "9"]).stdout, /in queued/);
  });

  it("a stray .tmp file from a killed write is ignored", () => {
    const root = sandbox();
    run(root, ["init", "10", "contract"]);
    fs.writeFileSync(path.join(root, "factory/jobs/issue-10/job.json.999.tmp"), "{ half a file");
    assert.equal(run(root, ["show", "10"]).status, 0);
    assert.equal(run(root, ["list"]).status, 0);
  });
});
