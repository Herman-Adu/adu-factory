// The branch on its way into a sandbox and back, with real git in a stand-in sandbox. What comes back was made by code nobody has
// reviewed, so the cases that matter are the ones where it is not what was asked for.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import { bringIn, runCommand, takeBranch } from "../src/code-box.ts";
import { SandboxConfigSchema } from "../src/schemas.ts";
import { openSandbox, sandboxName } from "../src/sandbox.ts";
import { fakeSbx } from "./fake-sbx.ts";
import { npm } from "./package-managers.ts";

const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A main checkout with a worktree on feat/7-x, one commit ahead, and an empty sandbox. */
function setup(over: { postSetup?: string[][]; envFiles?: string[] } = {}) {
  const dir = fs.realpathSync.native(tempDir("code-box-"));
  const root = path.join(dir, "repo");
  git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(dir, "clone", "-q", path.join(dir, "origin.git"), root);
  git(root, "checkout", "-q", "-B", "main");
  git(root, "config", "user.name", "Ada");
  git(root, "config", "user.email", "ada@example.test");
  fs.writeFileSync(path.join(root, ".gitignore"), "*.env\n");
  fs.writeFileSync(path.join(root, "a.txt"), "main\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");
  git(root, "push", "-q", "origin", "main");
  const worktree = path.join(dir, "wt");
  git(root, "worktree", "add", "-q", "-b", "feat/7-x", worktree, "origin/main");
  fs.writeFileSync(path.join(worktree, "b.txt"), "branch\n");
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", "feat: b");
  fs.writeFileSync(path.join(root, "secret.env"), "SECRET=1");
  fs.writeFileSync(path.join(worktree, "secret.env"), "SECRET=1");
  fs.writeFileSync(path.join(worktree, "stray.txt"), "not committed");
  const config = SandboxConfigSchema.parse({ template: "t:v1", envFiles: over.envFiles ?? [] });
  const sbx = fakeSbx();
  const box = openSandbox(sbx, { root, issue: 7, role: "build", agent: "claude", packageManager: npm, config });
  const inside = path.join(sbx.dirOf(sandboxName(root, 7, "build")), "workspace");
  const from = { root, worktree, branch: "feat/7-x", base: "main", postSetup: over.postSetup ?? [], envFiles: config.envFiles };
  return { root, worktree, sbx, box, inside, from };
}
const commit = (inside: string, file: string, text: string, message = "feat: more") => {
  fs.mkdirSync(path.dirname(path.join(inside, file)), { recursive: true });
  fs.writeFileSync(path.join(inside, file), text);
  git(inside, "add", "-f", file);
  git(inside, "commit", "-q", "-m", message);
};

describe("bringIn", { timeout: 60_000 }, () => {
  it("brings the branch and the base, on the branch, and nothing that is not committed", () => {
    const { box, inside, from, worktree } = setup();
    const { start } = bringIn(box, from);
    assert.equal(start, git(worktree, "rev-parse", "HEAD"));
    assert.equal(git(inside, "rev-parse", "HEAD"), start);
    assert.equal(git(inside, "branch", "--show-current"), "feat/7-x");
    assert.equal(git(inside, "rev-parse", "origin/main"), git(worktree, "rev-parse", "origin/main"));
    assert.deepEqual(fs.readdirSync(inside).filter((f) => f !== ".git").sort(), [".gitignore", "a.txt", "b.txt"]);
    assert.equal(git(inside, "status", "--porcelain"), "");
  });
  it("leaves no address or path of the host in there, and commits as the person who runs the factory", () => {
    const { box, inside, from } = setup();
    bringIn(box, from);
    assert.equal(git(inside, "remote"), "");
    assert.equal(execFileSync("git", ["config", "user.name"], { cwd: inside, encoding: "utf8" }).trim(), "Ada");
  });
  it("takes an environment file in only when the config names it, and refuses when that one is missing", () => {
    const named = setup({ envFiles: ["secret.env"] });
    bringIn(named.box, named.from);
    assert.equal(fs.readFileSync(path.join(named.inside, "secret.env"), "utf8"), "SECRET=1");
    const { box, from } = setup({ envFiles: ["other.env"] });
    assert.throws(() => bringIn(box, from), /other\.env/);
  });
  it("runs the repo's setup inside, and says what it printed when it fails", () => {
    const good = setup({ postSetup: [["node", "-e", "require('fs').writeFileSync('ready', '')"]] });
    assert.equal(bringIn(good.box, good.from).setupProblem, null);
    assert.ok(fs.existsSync(path.join(good.inside, "ready")));
    assert.ok(!fs.existsSync(path.join(good.worktree, "ready")), "not on the host");
    const bad = setup({ postSetup: [["node", "-e", "console.error('lockfile is out of date'); process.exit(3)"], ["node", "-e", "require('fs').writeFileSync('ready', '')"]] });
    assert.match(bringIn(bad.box, bad.from).setupProblem ?? "", /^`node .*lockfile is out of date/s);
    assert.ok(!fs.existsSync(path.join(bad.inside, "ready")), "the step after it did not run");
  });
});

describe("runCommand", { timeout: 60_000 }, () => {
  it("tells a failed command from one that ran out of time, and gives both outputs", () => {
    const { box, from, sbx } = setup();
    bringIn(box, from);
    const failed = runCommand(box, `node -e "console.log('out'); console.error('boom'); process.exit(3)"`, 20);
    assert.deepEqual([failed.exitCode, failed.timedOut], [3, false]);
    assert.match(failed.output, /out[\s\S]*boom/);
    sbx.on = (inner) => (inner[0] === "timeout" ? { status: 124 } : undefined);
    assert.equal(runCommand(box, "slow", 0).timedOut, true);
    assert.equal(runCommand(box, "exits with 124 at once", 20).timedOut, false);
  });
  it("throws when the sandbox is gone: that says nothing about the command", () => {
    const { box, from } = setup();
    bringIn(box, from);
    box.close();
    assert.throws(() => runCommand(box, "npm test", 20), /sandbox/);
  });
});

describe("takeBranch", { timeout: 60_000 }, () => {
  it("moves the worktree to the new commits, with no hook of the repo or the branch run", () => {
    const { root, box, inside, from, worktree } = setup();
    const ran = path.join(root, "hooked");
    const { start } = bringIn(box, from);
    git(root, "config", "core.hooksPath", "hooks");
    commit(inside, "hooks/post-merge", `#!/bin/sh\ntouch "${ran.replaceAll("\\", "/")}"\n`);
    git(inside, "update-index", "--chmod=+x", "hooks/post-merge");
    git(inside, "commit", "-q", "-m", "chore: x");
    assert.deepEqual(takeBranch(box, { ...from, start }), { ok: true, head: git(inside, "rev-parse", "HEAD") });
    assert.equal(git(worktree, "rev-parse", "HEAD"), git(inside, "rev-parse", "HEAD"));
    assert.ok(fs.existsSync(path.join(worktree, "hooks/post-merge")));
    commit(inside, "c.txt", "c");
    assert.ok(takeBranch(box, { ...from, start }).ok);
    assert.equal(fs.existsSync(ran), false);
    assert.equal(git(root, "for-each-ref", "refs/factory"), "", "nothing is left of the way in");
  });
  it("is content with a branch that has not moved", () => {
    const { box, from } = setup();
    const { start } = bringIn(box, from);
    assert.deepEqual(takeBranch(box, { ...from, start }), { ok: true, head: start });
  });
  it("takes a merge of the base, which a conflict round makes", () => {
    const { root, box, inside, from, worktree } = setup();
    fs.writeFileSync(path.join(root, "a.txt"), "moved on\n");
    git(root, "commit", "-q", "-am", "main moves");
    git(root, "push", "-q", "origin", "main");
    const { start } = bringIn(box, from);
    git(inside, "merge", "-q", "--no-edit", "origin/main");
    assert.ok(takeBranch(box, { ...from, start }).ok);
    assert.equal(fs.readFileSync(path.join(worktree, "a.txt"), "utf8").trim(), "moved on");
  });
  it("refuses a history that was rewritten, and leaves the worktree where it was", () => {
    const { box, inside, from, worktree } = setup();
    const { start } = bringIn(box, from);
    git(inside, "commit", "-q", "--amend", "-m", "feat: other");
    const r = takeBranch(box, { ...from, start });
    assert.ok(!r.ok && /rewr/.test(r.reason), JSON.stringify(r));
    assert.equal(git(worktree, "rev-parse", "HEAD"), start);
  });
  it("refuses what is not a bundle of the branch, and touches no other branch", () => {
    const { root, box, inside, from, sbx, worktree } = setup();
    const { start } = bringIn(box, from);
    const main = git(root, "rev-parse", "main");
    commit(inside, "c.txt", "c");
    git(inside, "branch", "main");
    assert.ok(takeBranch(box, { ...from, start }).ok);
    assert.equal(git(root, "rev-parse", "main"), main, "a branch of another name does not come along");
    const head = git(worktree, "rev-parse", "HEAD");
    commit(inside, "d.txt", "d");
    sbx.on = (inner) => (inner.includes("bundle") ? { stdout: "# v2 git bundle\nrubbish" } : undefined);
    assert.equal(takeBranch(box, { ...from, start }).ok, false);
    assert.equal(git(worktree, "rev-parse", "HEAD"), head);
  });
});
