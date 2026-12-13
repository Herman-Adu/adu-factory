import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "../test-kit.mjs";

import { COPILOT, copilotReviewVerdict, FIX_SUBJECT } from "./gate.mjs";
import { makeCleanMerge, makeRangeSince } from "./range.mjs";

// Real repositories, no mocks: the builder is nothing but git's own behaviour.
let dir;
let emptyConfig;
const git = (...args) =>
  execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

function commit(file, text, msg) {
  fs.writeFileSync(path.join(dir, file), text);
  git("add", file);
  git("commit", "-m", msg);
  return git("rev-parse", "HEAD");
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "range-"));
  emptyConfig = path.join(dir, "..", `empty-${path.basename(dir)}.gitconfig`);
  fs.writeFileSync(emptyConfig, "");
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(emptyConfig, { force: true });
});

const build = (head, baseMerge = () => false) => makeRangeSince({ run: (args) => git(...args), baseMerge, head });

describe("makeRangeSince against real history", () => {
  it("lists the commits newest first and the changed files for a linear history", () => {
    commit("a.txt", "1", "base");
    const reviewed = commit("a.txt", "2", "feat: reviewed");
    const c1 = commit("b.txt", "x", FIX_SUBJECT);
    const c2 = commit("a.txt", "3", FIX_SUBJECT);
    const range = build(c2)(reviewed);
    expect(range.commits.map((c) => c.sha)).toEqual([c2, c1]);
    expect(range.commits.every((c) => c.subject === FIX_SUBJECT && c.parents.length === 1)).toBe(true);
    expect(range.files.sort()).toEqual(["a.txt", "b.txt"]);
  });

  it("returns null when the reviewed commit is not an ancestor", () => {
    commit("a.txt", "1", "base");
    git("checkout", "-q", "-b", "other");
    const other = commit("o.txt", "o", "other work");
    git("checkout", "-q", "main");
    const head = commit("a.txt", "2", FIX_SUBJECT);
    expect(build(head)(other)).toBeNull();
  });

  it("returns null for a reviewed commit that is not a full sha", () => {
    const head = commit("a.txt", "1", "base");
    expect(build(head)("HEAD")).toBeNull();
  });

  it("returns an empty range when the reviewed commit is the head", () => {
    const head = commit("a.txt", "1", "base");
    expect(build(head)(head)).toEqual({ commits: [], files: [] });
  });

  it("returns null when the reviewed commit sits off the first-parent line", () => {
    commit("a.txt", "1", "base");
    git("checkout", "-q", "-b", "side");
    const side = commit("s.txt", "s", "side work");
    git("checkout", "-q", "main");
    commit("m.txt", "m", "main work");
    git("merge", "-q", "--no-ff", "-m", "Merge side", "side");
    const head = git("rev-parse", "HEAD");
    expect(build(head)(side)).toBeNull();
  });

  it("marks a merge by what baseMerge says, clean or not", () => {
    commit("a.txt", "1", "base");
    git("checkout", "-q", "-b", "feature");
    const reviewed = commit("f.txt", "f", "feat: reviewed");
    git("checkout", "-q", "main");
    commit("m.txt", "m", "main moves");
    git("checkout", "-q", "feature");
    git("merge", "-q", "--no-ff", "-m", "Merge main", "main");
    const merge = git("rev-parse", "HEAD");
    const clean = build(merge, () => true)(reviewed);
    expect(clean.commits.length).toBe(1);
    expect(clean.commits[0].parents.length).toBe(2);
    expect(clean.commits[0].mergesOnlyBase).toBe(true);
    expect(build(merge, () => false)(reviewed).commits[0].mergesOnlyBase).toBe(false);
  });

  it("throws on a git failure instead of answering", () => {
    const head = commit("a.txt", "1", "base");
    const missing = "0".repeat(40);
    expect(() => build(head)(missing)).toThrow(/git/i);
  });

  it("feeds the verdict: fix commits pass, a feature commit refuses, a failure refuses", () => {
    commit("a.txt", "1", "base");
    const reviewed = commit("a.txt", "2", "feat: reviewed");
    const fix = commit("a.txt", "3", FIX_SUBJECT);
    const reviews = [{ user: { login: COPILOT }, state: "COMMENTED", commit_id: reviewed, submitted_at: "2026-12-01T00:00:00Z" }];
    const v = copilotReviewVerdict({ reviews, head: fix, rangeSince: build(fix) });
    expect(v.ok).toBe(true);
    expect(v.reason).toMatch(/a\.txt/);

    const feat = commit("b.txt", "b", "feat: sneak in more");
    expect(copilotReviewVerdict({ reviews, head: feat, rangeSince: build(feat) }).ok).toBe(false);

    const failing = makeRangeSince({ run: () => { throw new Error("git down"); }, baseMerge: () => false, head: feat });
    expect(copilotReviewVerdict({ reviews, head: feat, rangeSince: failing }).ok).toBe(false);
  });
});

describe("makeCleanMerge against real history", () => {
  const fork = () => {
    commit("a.txt", "1", "base");
    git("checkout", "-q", "-b", "feature");
    const f = commit("f.txt", "f", "feat: reviewed");
    git("checkout", "-q", "main");
    const m = commit("m.txt", "m", "main moves");
    return { f, m };
  };
  const clean = (run = (args) => git(...args)) => makeCleanMerge({ run, fetchHead: () => {} });

  it("accepts a merge equal to what git produces, refuses one with an extra edit", () => {
    const { f, m } = fork();
    git("checkout", "-q", "feature");
    git("merge", "-q", "--no-ff", "-m", "Merge main", "main");
    expect(clean()(git("rev-parse", "HEAD"), [f, m])).toBe(true);
    fs.writeFileSync(path.join(dir, "x.txt"), "x");
    git("add", "x.txt");
    git("commit", "-q", "--amend", "--no-edit");
    expect(clean()(git("rev-parse", "HEAD"), [f, m])).toBe(false);
  });

  it("answers false for a conflict", () => {
    commit("a.txt", "1", "base");
    git("checkout", "-q", "-b", "feature");
    const f = commit("a.txt", "feature", "feat: edits a");
    git("checkout", "-q", "main");
    const m = commit("a.txt", "main", "main edits a");
    expect(clean()(f, [f, m])).toBe(false);
  });

  it("throws on an operational git failure instead of answering false", () => {
    const { f, m } = fork();
    const broken = (args) => {
      if (args[0] === "merge-tree") throw Object.assign(new Error("git down"), { status: 128 });
      return git(...args);
    };
    expect(() => clean(broken)(f, [f, m])).toThrow(/git down/);
  });

  it("makes the historical callback stop fixOnlySince's range instead of skipping the merge", () => {
    const { f, m } = fork();
    git("checkout", "-q", "feature");
    git("merge", "-q", "--no-ff", "-m", "Merge main", "main");
    const head = git("rev-parse", "HEAD");
    const broken = (args) => {
      if (args[0] === "merge-tree") throw Object.assign(new Error("git down"), { status: 128 });
      return git(...args);
    };
    const since = makeRangeSince({ run: (a) => git(...a), baseMerge: clean(broken), head });
    expect(() => since(f)).toThrow(/git down/);
  });
});
