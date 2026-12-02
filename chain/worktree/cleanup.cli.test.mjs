// Teardown for a repo with no devServer in worktree.config.json: a library repo has nothing
// to stop, and finish-work must still be able to remove its worktree.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "../test-kit.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");

let base;
let repo;
let tree;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-cli-"));
  repo = path.join(base, "repo");
  tree = path.join(base, "worktrees", "feat-1-x");
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] } }));
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  git("worktree", "add", "-q", "-b", "feat/1-x", tree);
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

describe("worktree.mjs cleanup", () => {
  it("removes the worktree and its branch when the repo has no devServer", () => {
    const res = spawnSync(process.execPath, [ENGINE, "cleanup", "feat/1-x"], { cwd: repo, encoding: "utf8" });
    expect(res.stderr).not.toContain("no devServer");
    expect(res.status).toBe(0);
    expect(fs.existsSync(tree)).toBe(false);
    const branches = execFileSync("git", ["branch", "--list", "feat/1-x"], { cwd: repo, encoding: "utf8" });
    expect(branches.trim()).toBe("");
  });
});
