// The factory's calls to the chain's worktree engine, against a real repository.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { fakeGh } from "../../chain/fake-gh.mjs";
import { tempDir } from "../../chain/test-fixtures.mjs";
import { createWorktree, mergeMethodOf } from "../src/engine.ts";

describe("createWorktree", { timeout: 120_000 }, () => {
  it("sets up a job's worktree again without a builder's edit to a copied file, which no diff shows", () => {
    const dir = fs.realpathSync.native(tempDir("engine-test-"));
    const root = path.join(dir, "repo");
    const wt = path.join(dir, "worktrees", "feat-7-x");
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root, stdio: "ignore" });
    fs.mkdirSync(root);
    git("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(root, ".gitignore"), "local.env\n");
    fs.writeFileSync(path.join(root, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, copy: ["local.env"], verify: { steps: ["test"] } }));
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    git("worktree", "add", "-q", "-b", "feat/7-x", wt);
    fs.writeFileSync(path.join(root, "local.env"), "main");
    fs.writeFileSync(path.join(wt, "local.env"), "the builder's");

    process.env["NODE_OPTIONS"] = fakeGh(dir, `return JSON.stringify({ number: 7, labels: [] });`).join(" "); // no network

    assert.equal(path.resolve(createWorktree(root, "feat/7-x")), wt);
    assert.equal(fs.readFileSync(path.join(wt, "local.env"), "utf8"), "main");
  });
});

describe("mergeMethodOf", { timeout: 120_000 }, () => {
  it("is the answer of the repo's command, throws when there is none to use, and is null without the setting", () => {
    const dir = fs.realpathSync.native(tempDir("engine-method-"));
    const root = path.join(dir, "repo");
    const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(dir, "clone", "-q", path.join(dir, "origin.git"), root);
    git(root, "checkout", "-q", "-B", "main");
    const mergeMethodCommand = ["node", "method.mjs"];
    fs.writeFileSync(path.join(root, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, mergeMethodCommand, verify: { steps: ["test"] } }));
    fs.writeFileSync(path.join(root, "method.mjs"), `console.log("merge");`);
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "init");
    git(root, "push", "-q", "origin", "main");
    const head = git(root, "rev-parse", "HEAD");

    assert.equal(mergeMethodOf(root, { mergeMethodCommand }, head), "merge");
    fs.writeFileSync(path.join(root, "method.mjs"), `console.log("rebase");`);
    assert.throws(() => mergeMethodOf(root, { mergeMethodCommand }, head), /it printed: rebase/);
    assert.equal(mergeMethodOf(root, { mergeMethodCommand: null }, head), null);
  });
});
