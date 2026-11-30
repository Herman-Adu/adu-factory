import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { fetchWithoutPruning, parsePruneDryRun, sweepStale } from "../src/sweep.ts";

describe("parsePruneDryRun", () => {
  it("reads branch names, slashes included, and ignores the other lines", () => {
    const out = [
      "Pruning origin",
      "URL: https://github.com/o/r.git",
      " * [would prune] origin/docs/10-fixture-rename",
      " * [would prune] origin/fix/3-a",
    ].join("\n");
    assert.deepEqual(parsePruneDryRun(out, "origin"), ["docs/10-fixture-rename", "fix/3-a"]);
  });

  it("returns nothing when nothing would be pruned", () => {
    assert.deepEqual(parsePruneDryRun("", "origin"), []);
  });

  it("ignores another remote's refs", () => {
    assert.deepEqual(parsePruneDryRun(" * [would prune] upstream/x", "origin"), []);
  });
});

// Real repos, no mocks: the bug is git's own behaviour (squash merge + pruned tracking ref).
let dir = "";
const run = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const work = () => path.join(dir, "work");
const gitIn = (cwd: string) => (args: string[]) => run(cwd, ...args);

function commit(cwd: string, file: string, text: string, msg: string) {
  fs.writeFileSync(path.join(cwd, file), text);
  run(cwd, "add", file);
  run(cwd, "commit", "-m", msg);
}

/** A pushed, upstream-tracked branch. `squash` lands its content on origin/main, then the remote
 *  branch is deleted, as a squash-merge with delete_branch_on_merge does. */
function pushedBranch(name: string, { squash }: { squash: boolean }) {
  const file = `${name.replace("/", "-")}.txt`;
  run(work(), "checkout", "-q", "-b", name, "main");
  commit(work(), file, name, `feat: ${name}`);
  run(work(), "push", "-q", "-u", "origin", name);
  run(work(), "checkout", "-q", "main");
  const other = path.join(dir, "other");
  if (squash) {
    run(other, "pull", "-q", "origin", "main");
    commit(other, file, name, `feat: ${name} (squashed)`);
    run(other, "push", "-q", "origin", "main");
  }
  run(other, "push", "-q", "origin", "--delete", name);
}

const locals = () => run(work(), "branch", "--format=%(refname:short)").split("\n");
const remoteRefs = () =>
  run(work(), "for-each-ref", "--format=%(refname:short)", "refs/remotes/origin/").split("\n").filter(Boolean);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-"));
  const bare = path.join(dir, "origin.git");
  run(dir, "init", "-q", "--bare", "-b", "main", bare);
  for (const c of ["work", "other"]) {
    run(dir, "clone", "-q", bare, c);
    run(path.join(dir, c), "config", "user.email", "t@example.com");
    run(path.join(dir, c), "config", "user.name", "t");
    run(path.join(dir, c), "config", "commit.gpgsign", "false");
  }
  commit(work(), "README", "x", "chore: seed");
  run(work(), "branch", "-M", "main");
  run(work(), "push", "-q", "-u", "origin", "main");
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

describe("sweepStale", () => {
  it("reproduces the bug: a plain prune strands a squash-merged branch that -d could have deleted", () => {
    pushedBranch("fix/1-a", { squash: true });
    pushedBranch("fix/2-b", { squash: true });
    run(work(), "branch", "-d", "fix/1-a"); // the old order: delete one, then prune everything
    run(work(), "fetch", "--prune", "origin");
    assert.throws(() => run(work(), "branch", "-d", "fix/2-b"), /not fully merged/);
  });

  it("deletes every squash-merged branch whose remote is gone, then prunes their refs", () => {
    pushedBranch("fix/1-a", { squash: true });
    pushedBranch("fix/2-b", { squash: true });
    run(work(), "fetch", "origin"); // a plain fetch, as before: refs still present
    const r = sweepStale({ git: gitIn(work()), remote: "origin", inUse: new Set(), isMerged: () => true });
    assert.deepEqual([...r.deleted].sort(), ["fix/1-a", "fix/2-b"]);
    assert.deepEqual(r.kept, []);
    assert.deepEqual(locals(), ["main"]);
    assert.equal(remoteRefs().some((n) => n.includes("fix/")), false);
  });

  it("keeps a branch with unpushed work, and its tracking ref, so a later run can retry", () => {
    pushedBranch("fix/3-c", { squash: false });
    run(work(), "checkout", "-q", "fix/3-c");
    commit(work(), "extra.txt", "unpushed", "feat: unpushed work");
    run(work(), "checkout", "-q", "main");
    const r = sweepStale({ git: gitIn(work()), remote: "origin", inUse: new Set(), isMerged: () => true });
    assert.deepEqual(r.deleted, []);
    assert.deepEqual(r.kept.map((k) => k.branch), ["fix/3-c"]);
    assert.ok(locals().includes("fix/3-c"));
    assert.ok(remoteRefs().includes("origin/fix/3-c"));
  });

  it("leaves a branch that a worktree has checked out", () => {
    pushedBranch("fix/4-d", { squash: true });
    const r = sweepStale({ git: gitIn(work()), remote: "origin", inUse: new Set(["fix/4-d"]), isMerged: () => true });
    assert.deepEqual(r.deleted, []);
    assert.deepEqual(r.kept.map((k) => k.branch), ["fix/4-d"]);
    assert.ok(locals().includes("fix/4-d"));
  });

  it("prunes a stale ref that has no local branch at all", () => {
    pushedBranch("fix/5-e", { squash: true });
    run(work(), "branch", "-d", "fix/5-e");
    const r = sweepStale({ git: gitIn(work()), remote: "origin", inUse: new Set(), isMerged: () => true });
    assert.deepEqual(r.deleted, []);
    assert.equal(remoteRefs().includes("origin/fix/5-e"), false);
  });

  it("touches nothing when the remote cannot be reached", () => {
    pushedBranch("fix/6-f", { squash: true });
    run(work(), "remote", "set-url", "origin", path.join(dir, "missing.git"));
    const r = sweepStale({ git: gitIn(work()), remote: "origin", inUse: new Set(), isMerged: () => true });
    assert.equal(r.offline, true);
    assert.ok(locals().includes("fix/6-f"));
  });

  it("a fetch afterwards must not prune the refs it kept, even with fetch.prune configured", () => {
    run(work(), "config", "fetch.prune", "true");
    pushedBranch("fix/7-g", { squash: false });
    run(work(), "checkout", "-q", "fix/7-g");
    commit(work(), "extra.txt", "unpushed", "feat: unpushed work");
    run(work(), "checkout", "-q", "main");
    sweepStale({ git: gitIn(work()), remote: "origin", inUse: new Set(), isMerged: () => true });
    fetchWithoutPruning({ git: gitIn(work()), remote: "origin" });
    assert.ok(remoteRefs().includes("origin/fix/7-g"));
    // and the config really would have pruned it: a bare fetch drops the ref
    run(work(), "fetch", "origin");
    assert.equal(remoteRefs().includes("origin/fix/7-g"), false);
  });

  it("finds a renamed local branch through its upstream and deletes it", () => {
    pushedBranch("fix/8-h", { squash: true });
    run(work(), "branch", "-m", "fix/8-h", "saved"); // upstream stays origin/fix/8-h
    const r = sweepStale({ git: gitIn(work()), remote: "origin", inUse: new Set(), isMerged: () => true });
    assert.deepEqual(r.deleted, ["saved"]);
    assert.deepEqual(locals(), ["main"]);
    assert.equal(remoteRefs().includes("origin/fix/8-h"), false);
  });

  it("keeps the ref while a renamed branch is checked out in a worktree", () => {
    pushedBranch("fix/9-i", { squash: true });
    run(work(), "branch", "-m", "fix/9-i", "saved");
    const r = sweepStale({ git: gitIn(work()), remote: "origin", inUse: new Set(["saved"]), isMerged: () => true });
    assert.deepEqual(r.deleted, []);
    assert.deepEqual(r.kept.map((k) => k.branch), ["saved"]);
    assert.ok(locals().includes("saved"));
    assert.ok(remoteRefs().includes("origin/fix/9-i"));
  });

  it("keeps a branch whose remote was deleted without a merge, and its ref", () => {
    pushedBranch("fix/10-j", { squash: false }); // closed unmerged: tip still equals its upstream
    const seen: string[][] = [];
    const r = sweepStale({
      git: gitIn(work()), remote: "origin", inUse: new Set(),
      isMerged: (remoteBranch, tip) => { seen.push([remoteBranch, tip]); return false; },
    });
    assert.deepEqual(r.deleted, []);
    assert.deepEqual(r.kept.map((k) => k.branch), ["fix/10-j"]);
    assert.ok(locals().includes("fix/10-j"));
    assert.ok(remoteRefs().includes("origin/fix/10-j"));
    assert.deepEqual(seen, [["fix/10-j", run(work(), "rev-parse", "fix/10-j")]]);
  });

  it("keeps a branch when the merge check itself fails", () => {
    pushedBranch("fix/11-k", { squash: true });
    const r = sweepStale({
      git: gitIn(work()), remote: "origin", inUse: new Set(),
      isMerged: () => { throw new Error("gh unavailable"); },
    });
    assert.deepEqual(r.deleted, []);
    assert.ok(locals().includes("fix/11-k"));
    assert.ok(remoteRefs().includes("origin/fix/11-k"));
  });
});
