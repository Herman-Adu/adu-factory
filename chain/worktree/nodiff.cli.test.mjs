// A ticket labelled `no-diff`: `create` refuses it and `rungs` prints its own ladder. A real repo with
// a bare origin; `gh` is answered by a preload, so no network.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { fakeGh } from "../fake-gh.mjs";
import { tempDir } from "../test-fixtures.mjs";
import { beforeEach, describe, expect, it } from "../test-kit.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");
const LABELLED = { number: 7, title: "x", state: "open", repository_url: "https://api.github.com/repos/o/r", labels: [{ name: "enhancement" }, { name: "no-diff" }], assignees: [{ login: "me" }] };
const PLAIN = { ...LABELLED, labels: [{ name: "enhancement" }] };

let base;
let repo;
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "ignore" });
const treePath = () => path.join(base, "worktrees", "feat-7-x");

beforeEach(() => {
  base = tempDir("nodiff-cli-");
  repo = path.join(base, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] } }));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  git(base, "clone", "-q", "--bare", repo, "origin.git");
  git(repo, "remote", "add", "origin", path.join(base, "origin.git"));
  git(repo, "fetch", "-q", "origin");
});

/** Run the engine with issue 7 answered as `issue` (null: the read fails) and no pull request anywhere. */
function run(issue, ...args) {
  const gh = fakeGh(
    base,
    `if (call.endsWith("/issues/7")) { const issue = ${JSON.stringify(issue)}; if (!issue) throw new Error("HTTP 401"); return JSON.stringify(issue); }
if (call.includes("/pulls?")) return "[]";
throw new Error("unexpected gh " + call);`,
  );
  return spawnSync(process.execPath, [...gh, ENGINE, ...args], { cwd: repo, encoding: "utf8" });
}
const header = (res) => res.stdout.split("\n")[0];

describe("worktree.mjs create and the no-diff label", () => {
  it("refuses a labelled ticket, says why, and makes neither worktree nor branch", () => {
    const res = run(LABELLED, "create", "feat/7-x");
    expect(res.status).toBe(3);
    expect(res.stderr).toMatch(/#7 is labelled `no-diff`.*no worktree/);
    expect(res.stderr).toMatch(/take the label off/);
    expect(fs.existsSync(treePath())).toBe(false);
    expect(execFileSync("git", ["branch", "--list", "feat/7-x"], { cwd: repo, encoding: "utf8" })).toBe("");
  });

  it("creates the worktree of a ticket without the label", () => {
    const res = run(PLAIN, "create", "feat/7-x");
    expect(res.status).toBe(0);
    expect(res.stderr).not.toContain("no-diff");
    expect(fs.existsSync(treePath())).toBe(true);
  });

  it("still creates it when the label cannot be read, and says so", () => {
    const res = run(null, "create", "feat/7-x");
    expect(res.status).toBe(0);
    expect(res.stderr).toMatch(/could not read whether #7 is labelled `no-diff` \(HTTP 401\)/);
    expect(fs.existsSync(treePath())).toBe(true);
  });
});

describe("worktree.mjs rungs and the no-diff label", () => {
  it("goes from start-work to work to none, from the assignees and the state", () => {
    expect(header(run({ ...LABELLED, assignees: [] }, "rungs", "7"))).toBe("Rungs for Issue 7   ← next: start-work");
    expect(header(run(LABELLED, "rungs", "7"))).toBe("Rungs for Issue 7   ← next: work");
    const closed = run({ ...LABELLED, state: "closed" }, "rungs", "7");
    expect(header(closed)).toBe("Rungs for Issue 7   ← next: none");
    expect(closed.stdout).not.toContain("note:");
  });

  it("the command that closes it names the repo the ticket was read from", () => {
    expect(run(LABELLED, "rungs", "7").stdout).toContain('gh api --silent -X PATCH "repos/o/r/issues/7" -f state=closed');
  });

  it("finish refuses it and points at that command", () => {
    const res = run(LABELLED, "finish", "7");
    expect(res.status).toBe(3);
    expect(res.stderr).toMatch(/labelled `no-diff`: once its result is on the issue, close it/);
    expect(res.stdout).toContain('"repos/o/r/issues/7"');
  });

  it("reports a branch with commits, in its worktree", () => {
    git(repo, "worktree", "add", "-q", "-b", "feat/7-x", treePath());
    git(treePath(), "commit", "-q", "--allow-empty", "-m", "work");
    const res = run(LABELLED, "rungs", "7");
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/note: feat\/7-x has 1 commit not on origin\/main, in .*feat-7-x/);
  });

  it("reports a branch that is only on origin, and not another issue's", () => {
    git(repo, "checkout", "-q", "-b", "fix/7-y");
    git(repo, "commit", "-q", "--allow-empty", "-m", "one");
    git(repo, "commit", "-q", "--allow-empty", "-m", "two");
    git(repo, "push", "-q", "origin", "fix/7-y", "fix/7-y:feat/70-z");
    git(repo, "checkout", "-q", "main");
    git(repo, "branch", "-q", "-D", "fix/7-y");
    const { stdout } = run(LABELLED, "rungs", "7");
    expect(stdout).toContain("note: fix/7-y has 2 commits not on origin/main\n");
    expect(stdout).not.toContain("feat/70-z");
  });

  it("reports a branch pushed from elsewhere that this clone never fetched", () => {
    const other = path.join(base, "other");
    git(base, "clone", "-q", "origin.git", "other");
    git(other, "checkout", "-q", "-b", "fix/7-far");
    git(other, "commit", "-q", "--allow-empty", "-m", "far");
    git(other, "push", "-q", "origin", "fix/7-far");
    expect(run(LABELLED, "rungs", "7").stdout).toContain("note: fix/7-far has commits that could not be counted against origin/main");
  });

  it("does not report a branch that is gone from origin, whatever tracking ref is left", () => {
    git(repo, "checkout", "-q", "-b", "fix/7-y");
    git(repo, "commit", "-q", "--allow-empty", "-m", "one");
    git(repo, "push", "-q", "origin", "fix/7-y");
    git(repo, "checkout", "-q", "main");
    git(repo, "branch", "-q", "-D", "fix/7-y");
    git(path.join(base, "origin.git"), "branch", "-q", "-D", "fix/7-y");
    expect(run(LABELLED, "rungs", "7").stdout).not.toContain("note:");
  });

  it("says so when origin cannot be read, and reports this clone's branches and origin's as last fetched", () => {
    git(repo, "checkout", "-q", "-b", "fix/7-y");
    git(repo, "commit", "-q", "--allow-empty", "-m", "one");
    git(repo, "push", "-q", "origin", "fix/7-y:fix/7-fetched");
    git(repo, "checkout", "-q", "main");
    git(repo, "remote", "set-url", "origin", path.join(base, "gone.git"));
    const res = run(LABELLED, "rungs", "7");
    expect(res.stderr).toMatch(/could not read the branches on origin/);
    expect(res.stdout).toContain("note: fix/7-y has 1 commit not on origin/main\n");
    expect(res.stdout).toContain("note: fix/7-fetched has 1 commit not on origin/main\n");
  });

  it("without the label, or with it unreadable, the usual block stands", () => {
    expect(run(PLAIN, "rungs", "7").stdout).toContain("make-pr from");
    const res = run(null, "rungs", "7");
    expect(res.stdout).toContain("make-pr from");
    expect(res.stderr).toMatch(/could not read whether #7 is labelled `no-diff`/);
  });
});
