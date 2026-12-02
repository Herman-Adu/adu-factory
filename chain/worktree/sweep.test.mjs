import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "../test-kit.mjs";

import { fetchWithoutPruning, parsePruneDryRun, sweepStale } from "./sweep.mjs";

describe("parsePruneDryRun", () => {
  it("reads branch names, slashes included, and ignores the other lines", () => {
    const out = [
      "Pruning origin",
      "URL: https://github.com/o/r.git",
      " * [would prune] origin/docs/10-fixture-rename",
      " * [would prune] origin/fix/3-a",
    ].join("\n");
    expect(parsePruneDryRun(out, "origin")).toEqual(["docs/10-fixture-rename", "fix/3-a"]);
  });
  it("returns nothing when nothing would be pruned", () => {
    expect(parsePruneDryRun("", "origin")).toEqual([]);
  });
  it("ignores another remote's refs", () => {
    expect(parsePruneDryRun(" * [would prune] upstream/x", "origin")).toEqual([]);
  });
});

// Real repos, no mocks: the bug is git's own behaviour (squash merge + pruned tracking ref).
let dir;
let emptyConfig;
// Every git call here runs with the developer's global and system config shut out, so the
// suite's result cannot depend on whoever runs it. Exercised below for fetch.prune only.
const isolatedEnv = () => ({ ...process.env, GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: "1" });
const run = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: isolatedEnv(), stdio: ["ignore", "pipe", "pipe"] }).trim();
const gitIn = (cwd) => (args) => run(cwd, ...args);

function commit(cwd, file, text, msg) {
  fs.writeFileSync(path.join(cwd, file), text);
  run(cwd, "add", file);
  run(cwd, "commit", "-m", msg);
}

/** Clone with a pushed, upstream-tracked branch. `squash` lands its content on origin/main, then
 *  the remote branch is deleted, exactly as a squash-merge with delete_branch_on_merge does. */
function pushedBranch(name, { squash }) {
  const work = path.join(dir, "work");
  run(work, "checkout", "-q", "-b", name, "main");
  commit(work, `${name.replace("/", "-")}.txt`, name, `feat: ${name}`);
  run(work, "push", "-q", "-u", "origin", name);
  run(work, "checkout", "-q", "main");
  if (squash) {
    const other = path.join(dir, "other");
    run(other, "pull", "-q", "origin", "main");
    commit(other, `${name.replace("/", "-")}.txt`, name, `feat: ${name} (squashed)`);
    run(other, "push", "-q", "origin", "main");
    run(other, "push", "-q", "origin", "--delete", name);
  } else {
    run(path.join(dir, "other"), "push", "-q", "origin", "--delete", name);
  }
}

const locals = () => run(path.join(dir, "work"), "branch", "--format=%(refname:short)").split("\n");
const remoteRefs = () =>
  run(path.join(dir, "work"), "for-each-ref", "--format=%(refname:short)", "refs/remotes/origin/")
    .split("\n").filter(Boolean);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-"));
  emptyConfig = path.join(dir, "empty.gitconfig");
  fs.writeFileSync(emptyConfig, "");
  const bare = path.join(dir, "origin.git");
  run(dir, "init", "-q", "--bare", "-b", "main", bare);
  for (const c of ["work", "other"]) {
    run(dir, "clone", "-q", bare, c);
    run(path.join(dir, c), "config", "user.email", "t@example.com");
    run(path.join(dir, c), "config", "user.name", "t");
    run(path.join(dir, c), "config", "commit.gpgsign", "false");
  }
  commit(path.join(dir, "work"), "README", "x", "chore: seed");
  run(path.join(dir, "work"), "branch", "-M", "main");
  run(path.join(dir, "work"), "push", "-q", "-u", "origin", "main");
}, 60_000);

afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

describe("sweepStale", { timeout: 60_000 }, () => {
  it("reproduces the bug: a plain prune strands a squash-merged branch that -d could have deleted", () => {
    const work = path.join(dir, "work");
    pushedBranch("fix/1-a", { squash: true });
    pushedBranch("fix/2-b", { squash: true });
    // The old order: delete one branch, then prune everything.
    run(work, "branch", "-d", "fix/1-a");
    run(work, "fetch", "--prune", "origin");
    expect(() => run(work, "branch", "-d", "fix/2-b")).toThrow(/not fully merged/);
  });

  it("deletes every squash-merged branch whose remote is gone, then prunes their refs", () => {
    const work = path.join(dir, "work");
    pushedBranch("fix/1-a", { squash: true });
    pushedBranch("fix/2-b", { squash: true });
    run(work, "fetch", "origin"); // a plain fetch, as before: refs still present
    const r = sweepStale({ git: gitIn(work), remote: "origin", inUse: new Set(), isMerged: () => true });
    expect(r.deleted.sort()).toEqual(["fix/1-a", "fix/2-b"]);
    expect(r.kept).toEqual([]);
    expect(locals()).toEqual(["main"]);
    expect(remoteRefs().some((n) => n.includes("fix/"))).toBe(false);
  });

  it("keeps a branch with unpushed work, and its tracking ref, so a later run can retry", () => {
    const work = path.join(dir, "work");
    pushedBranch("fix/3-c", { squash: false });
    run(work, "checkout", "-q", "fix/3-c");
    commit(work, "extra.txt", "unpushed", "feat: unpushed work");
    run(work, "checkout", "-q", "main");
    const r = sweepStale({ git: gitIn(work), remote: "origin", inUse: new Set(), isMerged: () => true });
    expect(r.deleted).toEqual([]);
    expect(r.kept.map((k) => k.branch)).toEqual(["fix/3-c"]);
    expect(locals()).toContain("fix/3-c");
    expect(remoteRefs()).toContain("origin/fix/3-c");
  });

  it("leaves a branch that a worktree has checked out", () => {
    const work = path.join(dir, "work");
    pushedBranch("fix/4-d", { squash: true });
    const r = sweepStale({ git: gitIn(work), remote: "origin", inUse: new Set(["fix/4-d"]), isMerged: () => true });
    expect(r.deleted).toEqual([]);
    expect(r.kept.map((k) => k.branch)).toEqual(["fix/4-d"]);
    expect(locals()).toContain("fix/4-d");
  });

  it("prunes a stale ref that has no local branch at all", () => {
    const work = path.join(dir, "work");
    pushedBranch("fix/5-e", { squash: true });
    run(work, "branch", "-d", "fix/5-e");
    const r = sweepStale({ git: gitIn(work), remote: "origin", inUse: new Set(), isMerged: () => true });
    expect(r.deleted).toEqual([]);
    expect(remoteRefs()).not.toContain("origin/fix/5-e");
  });

  it("touches nothing when the remote cannot be reached", () => {
    const work = path.join(dir, "work");
    pushedBranch("fix/6-f", { squash: true });
    run(work, "remote", "set-url", "origin", path.join(dir, "missing.git"));
    const r = sweepStale({ git: gitIn(work), remote: "origin", inUse: new Set(), isMerged: () => true });
    expect(r.offline).toBe(true);
    expect(locals()).toContain("fix/6-f");
  });

  it("a fetch afterwards must not prune the refs it kept, even with fetch.prune configured", () => {
    const work = path.join(dir, "work");
    run(work, "config", "fetch.prune", "true");
    pushedBranch("fix/7-g", { squash: false });
    run(work, "checkout", "-q", "fix/7-g");
    commit(work, "extra.txt", "unpushed", "feat: unpushed work");
    run(work, "checkout", "-q", "main");
    sweepStale({ git: gitIn(work), remote: "origin", inUse: new Set(), isMerged: () => true });
    fetchWithoutPruning({ git: gitIn(work), remote: "origin" });
    expect(remoteRefs()).toContain("origin/fix/7-g");
    // and the config really would have pruned it: a bare fetch drops the ref
    run(work, "fetch", "origin");
    expect(remoteRefs()).not.toContain("origin/fix/7-g");
  });

  it("ignores the developer's global and system git config", () => {
    // A hostile ambient config: a plain `git fetch` would prune the stale ref if it reached git.
    // The helper must override it; a git call that bypassed `run` would not be covered here.
    const hostile = path.join(dir, "hostile.gitconfig");
    fs.writeFileSync(hostile, "[fetch]\n\tprune = true\n");
    const saved = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = hostile;
    try {
      const work = path.join(dir, "work");
      expect(run(work, "config", "--list")).not.toContain("fetch.prune");
      pushedBranch("fix/12-l", { squash: true });
      run(work, "fetch", "origin"); // would drop the stale ref if the global config reached it
      expect(remoteRefs()).toContain("origin/fix/12-l");
    } finally {
      if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = saved;
    }
  });

  it("finds a renamed local branch through its upstream and deletes it", () => {
    const work = path.join(dir, "work");
    pushedBranch("fix/8-h", { squash: true });
    run(work, "branch", "-m", "fix/8-h", "saved"); // upstream stays origin/fix/8-h
    const r = sweepStale({ git: gitIn(work), remote: "origin", inUse: new Set(), isMerged: () => true });
    expect(r.deleted).toEqual(["saved"]);
    expect(locals()).toEqual(["main"]);
    expect(remoteRefs()).not.toContain("origin/fix/8-h");
  });

  it("keeps the ref while a renamed branch is checked out in a worktree", () => {
    const work = path.join(dir, "work");
    pushedBranch("fix/9-i", { squash: true });
    run(work, "branch", "-m", "fix/9-i", "saved");
    const r = sweepStale({ git: gitIn(work), remote: "origin", inUse: new Set(["saved"]), isMerged: () => true });
    expect(r.deleted).toEqual([]);
    expect(r.kept.map((k) => k.branch)).toEqual(["saved"]);
    expect(locals()).toContain("saved");
    expect(remoteRefs()).toContain("origin/fix/9-i");
  });

  it("keeps a branch whose remote was deleted without a merge, and its ref", () => {
    const work = path.join(dir, "work");
    pushedBranch("fix/10-j", { squash: false }); // closed unmerged: tip still equals its upstream
    const seen = [];
    const r = sweepStale({
      git: gitIn(work), remote: "origin", inUse: new Set(),
      isMerged: (remoteBranch, tip) => { seen.push([remoteBranch, tip]); return false; },
    });
    expect(r.deleted).toEqual([]);
    expect(r.kept.map((k) => k.branch)).toEqual(["fix/10-j"]);
    expect(locals()).toContain("fix/10-j");
    expect(remoteRefs()).toContain("origin/fix/10-j");
    expect(seen).toEqual([["fix/10-j", run(work, "rev-parse", "fix/10-j")]]);
  });

  it("keeps a branch when the merge check itself fails", () => {
    const work = path.join(dir, "work");
    pushedBranch("fix/11-k", { squash: true });
    const r = sweepStale({
      git: gitIn(work), remote: "origin", inUse: new Set(),
      isMerged: () => { throw new Error("gh unavailable"); },
    });
    expect(r.deleted).toEqual([]);
    expect(locals()).toContain("fix/11-k");
    expect(remoteRefs()).toContain("origin/fix/11-k");
  });
});
