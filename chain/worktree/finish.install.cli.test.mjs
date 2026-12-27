// `worktree.mjs finish` pulls main past a lockfile change: the main checkout's dependencies follow. A real repo, origin
// and pull; `gh` answered by a preload, and npm by a stand-in that notes how it was called.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { fakeBin } from "../fake-bin.mjs";
import { fakeGh } from "../fake-gh.mjs";
import { tempDir } from "../test-fixtures.mjs";
import { beforeEach, describe, expect, it } from "../test-kit.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");
const MANAGER = `const fs = require("fs"), path = require("path");
fs.appendFileSync(path.join(__dirname, "ran.log"), process.argv.slice(2).join(" ") + " in " + path.basename(process.cwd()) + "\\n");
if (fs.existsSync(path.join(__dirname, "fail"))) { console.log("ERR_NO_NETWORK"); process.exit(7); }`;

let base;
let repo;
let env;

const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const write = (dir, files) => {
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), text);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "x");
};

beforeEach(() => {
  base = tempDir("finish-install-");
  repo = path.join(base, "repo");
  fs.mkdirSync(repo);
  env = fakeBin(path.join(base, "bin"), ["npm"], MANAGER);
});

/** `finish` in a repo with the files `before`, when the merged PR changes them as `merged` says. */
function finish(before, merged) {
  git(repo, "init", "-q", "-b", "main");
  write(repo, { "worktree.config.json": JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] } }), ...before });
  git(base, "clone", "-q", "--bare", repo, "origin.git");
  git(repo, "remote", "add", "origin", path.join(base, "origin.git"));
  git(repo, "push", "-q", "-u", "origin", "main");
  const sha = git(repo, "rev-parse", "HEAD");
  git(repo, "worktree", "add", "-q", "-b", "feat/7-x", path.join(base, "worktrees", "feat-7-x"));
  git(base, "clone", "-q", "origin.git", "other");
  write(path.join(base, "other"), merged);
  git(path.join(base, "other"), "push", "-q");
  const pull = { number: 9, state: "closed", merged: true, merged_at: "2026-12-24T10:00:00Z", merge_commit_sha: sha, head: { ref: "feat/7-x", sha }, base: { ref: "main" } };
  const gh = fakeGh(base, `if (args.includes("--slurp")) return "[[]]";
if (args.includes("graphql")) return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } });
return JSON.stringify(call.includes("/pulls/9") ? ${JSON.stringify(pull)} : [${JSON.stringify(pull)}]);`);
  const res = spawnSync(process.execPath, [...gh, ENGINE, "finish", "7"], { cwd: repo, encoding: "utf8", env });
  expect(git(repo, "rev-parse", "HEAD")).toBe(git(path.join(base, "other"), "rev-parse", "HEAD"));
  return res;
}
const ran = () => (fs.existsSync(path.join(base, "bin", "ran.log")) ? fs.readFileSync(path.join(base, "bin", "ran.log"), "utf8").trim().split("\n") : []);

// Which change installs what is in dependencies.test.mjs; here, that `finish` does it and lives with the outcome.
describe("finish installs in the main checkout after a lockfile change", () => {
  it("and says what it ran", () => {
    const res = finish({ "package-lock.json": "{}" }, { "package-lock.json": "{ }" });
    expect(ran()).toEqual(["npm ci in repo"]);
    expect(res.stdout).toContain("ok    install   package-lock.json changed: ran npm ci\n");
    expect(res.status).toBe(0);
  });

  it("a failed install shows what it printed, and the merge still counts as finished", () => {
    fs.writeFileSync(path.join(base, "bin", "fail"), "");
    const res = finish({ "package-lock.json": "{}" }, { "package-lock.json": "{ }" });
    expect(res.stdout).toMatch(/^warn {2}install {3}package-lock\.json changed, but .* it exited 7\. .* run there: npm ci$/m);
    expect(res.stderr).toContain("ERR_NO_NETWORK");
    expect(res.stdout).toContain("Rungs for Issue 7");
    expect(res.status).toBe(0);
  });
});
