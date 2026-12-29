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
  it("writes a job's branch to disk and runs nothing of it: no setup and no hook, and no ignored file of the main checkout goes in", () => {
    const dir = fs.realpathSync.native(tempDir("engine-test-"));
    const root = path.join(dir, "repo");
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root, stdio: "ignore" });
    fs.mkdirSync(path.join(root, "hooks"), { recursive: true });
    git("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(root, ".gitignore"), "*.env\nran-*\n");
    fs.writeFileSync(path.join(root, "setup.mjs"), `import fs from "node:fs"; fs.writeFileSync("ran-setup", "");`);
    fs.writeFileSync(path.join(root, "hooks/post-checkout"), "#!/bin/sh\ntouch ran-hook\n", { mode: 0o755 });
    fs.writeFileSync(path.join(root, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, copy: ["local.env"], postSetup: [["node", "setup.mjs"]], verify: { steps: ["test"] } }));
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    git("init", "-q", "--bare", "-b", "main", "../origin.git");
    git("remote", "add", "origin", "../origin.git");
    git("push", "-q", "origin", "main");
    git("config", "core.hooksPath", "hooks");
    fs.writeFileSync(path.join(root, "local.env"), "main");
    process.env["NODE_OPTIONS"] = fakeGh(dir, `return JSON.stringify({ number: 7, labels: [] });`).join(" "); // no network

    for (const _run of ["makes it", "finds it"]) {
      const wt = createWorktree(root, "feat/7-x");
      assert.deepEqual(fs.readdirSync(wt).filter((f) => f !== ".git").sort(), [".gitignore", "hooks", "setup.mjs", "worktree.config.json"]);
    }
  });
});

describe("mergeMethodOf", { timeout: 120_000 }, () => {
  /** A clone with this in its config, pushed, and a command that answers `merge`. */
  const repoWith = (over: object) => {
    const dir = fs.realpathSync.native(tempDir("engine-method-"));
    const root = path.join(dir, "repo");
    const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(dir, "clone", "-q", path.join(dir, "origin.git"), root);
    git(root, "checkout", "-q", "-B", "main");
    fs.writeFileSync(path.join(root, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] }, ...over }));
    fs.writeFileSync(path.join(root, "method.mjs"), `console.log("merge");`);
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "init");
    git(root, "push", "-q", "origin", "main");
    return { root, head: git(root, "rev-parse", "HEAD") };
  };

  it("is the answer of the repo's command, and throws when there is none to use", () => {
    const { root, head } = repoWith({ mergeMethodCommand: ["node", "method.mjs"] });
    assert.equal(mergeMethodOf(root, head), "merge");
    fs.writeFileSync(path.join(root, "method.mjs"), `console.log("rebase");`);
    assert.throws(() => mergeMethodOf(root, head), /it printed: rebase/);
  });
  it("is null in a repo without the setting", () => {
    const { root, head } = repoWith({});
    assert.equal(mergeMethodOf(root, head), null);
  });
});
