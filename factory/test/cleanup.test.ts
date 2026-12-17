// What a finished job leaves behind: rules with stubbed git, then the real git half against a real repository.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { cleanupJob, type CleanupDeps } from "../src/cleanup.ts";
import { gitCleanupDeps } from "../src/cleanup-observe.ts";

function stub(over: Partial<CleanupDeps> = {}, dirty = false) {
  const log: string[] = [];
  const deps: CleanupDeps = {
    findWorktree: () => ({ path: "/wt", branch: "feat/7-x" }),
    findBranch: () => null,
    isDirty: () => dirty,
    removeWorktree: (p) => { log.push(`remove ${p}`); },
    deleteLocalBranch: (b) => { log.push(`local ${b}`); },
    deleteRemoteBranch: (b) => { log.push(`remote ${b}`); },
    ...over,
  };
  return { deps, log };
}

describe("cleanupJob: the rules", () => {
  it("removes the worktree, then deletes the local and remote branch", () => {
    const s = stub();
    assert.deepEqual(cleanupJob(7, s.deps), []);
    assert.deepEqual(s.log, ["remove /wt", "local feat/7-x", "remote feat/7-x"]);
  });

  it("keeps a dirty worktree and its branch, and names the path", () => {
    const s = stub({}, true);
    const problems = cleanupJob(7, s.deps);
    assert.deepEqual(s.log, []);
    assert.match(problems.join(), /\/wt has uncommitted or untracked files/);
  });

  it("with no worktree, still deletes the branch it finds", () => {
    const s = stub({ findWorktree: () => null, findBranch: () => "feat/7-x" });
    assert.deepEqual(cleanupJob(7, s.deps), []);
    assert.deepEqual(s.log, ["local feat/7-x", "remote feat/7-x"]);
  });

  it("with nothing to clean, does nothing", () => {
    const s = stub({ findWorktree: () => null });
    assert.deepEqual(cleanupJob(7, s.deps), []);
    assert.deepEqual(s.log, []);
  });

  it("reports each failure and carries on, never throwing", () => {
    const s = stub({ deleteLocalBranch: () => { throw new Error("locked"); } });
    const problems = cleanupJob(7, s.deps);
    assert.match(problems.join(), /local branch feat\/7-x: locked/);
    assert.ok(s.log.includes("remote feat/7-x"));
    assert.equal(cleanupJob(7, stub({ removeWorktree: () => { throw new Error("busy"); } }).deps).length, 1);
    assert.equal(cleanupJob(7, stub({ findWorktree: () => { throw new Error("git gone"); } }).deps).length, 1);
  });
});

describe("gitCleanupDeps: against a real repository and remote", () => {
  const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  function repo() {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-test-")));
    const remote = path.join(dir, "remote.git");
    const root = path.join(dir, "repo");
    git(dir, "init", "--bare", "-b", "main", remote);
    git(dir, "clone", remote, root);
    git(root, "config", "user.email", "t@example.com");
    git(root, "config", "user.name", "t");
    git(root, "config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(root, "a.txt"), "a");
    git(root, "add", ".");
    git(root, "commit", "-m", "init");
    git(root, "push", "origin", "main");
    const wt = path.join(dir, "worktrees", "feat-7-x");
    git(root, "worktree", "add", "-b", "feat/7-x", wt);
    git(wt, "push", "origin", "feat/7-x");
    return { root, wt, remote };
  }
  const trees = (root: string) => git(root, "worktree", "list", "--porcelain");
  const branches = (root: string) => git(root, "branch", "--list");
  const remotes = (remote: string) => git(remote, "branch", "--list");

  it("leaves no worktree and no branch, local or remote", () => {
    const { root, wt, remote } = repo();
    assert.deepEqual(cleanupJob(7, gitCleanupDeps(root)), []);
    assert.ok(!trees(root).includes("feat/7-x"));
    assert.ok(!fs.existsSync(wt));
    assert.ok(!branches(root).includes("feat/7-x"));
    assert.ok(!remotes(remote).includes("feat/7-x"));
  });

  it("is not an error when the remote branch is already gone", () => {
    const { root, remote } = repo();
    git(remote, "branch", "-D", "feat/7-x");
    assert.deepEqual(cleanupJob(7, gitCleanupDeps(root)), []);
    assert.ok(!branches(root).includes("feat/7-x"));
  });

  it("keeps a dirty worktree and its branches, and names the path", () => {
    const { root, wt, remote } = repo();
    fs.writeFileSync(path.join(wt, "stray.txt"), "unsaved");
    const problems = cleanupJob(7, gitCleanupDeps(root));
    assert.ok(problems.join().includes(wt.replaceAll("\\", "/")), problems.join());
    assert.ok(fs.existsSync(path.join(wt, "stray.txt")));
    assert.ok(branches(root).includes("feat/7-x"));
    assert.ok(remotes(remote).includes("feat/7-x"));
  });

  it("does not touch another issue's branch", () => {
    const { root } = repo();
    git(root, "branch", "feat/70-y");
    assert.deepEqual(cleanupJob(7, gitCleanupDeps(root)), []);
    assert.ok(branches(root).includes("feat/70-y"));
  });
});
