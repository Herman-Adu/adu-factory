// The evidence behind the `implement` tick, through the real CLIs: a repo with a linked worktree,
// `npm run` steps that really run, and `gh` answered by a preload so nothing reaches the network.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "../test-kit.mjs";

const CHAIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENGINE = path.join(CHAIN, "worktree.mjs");
const VERIFY = path.join(CHAIN, "verify.mjs");

let base;
let repo;
let wt;
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const head = () => git(wt, "rev-parse", "HEAD");
function commit(file, text = file) {
  fs.writeFileSync(path.join(wt, file), text);
  git(wt, "add", "-A");
  git(wt, "commit", "-q", "-m", file);
}

const node = (cwd, args) => spawnSync(process.execPath, args, { cwd, encoding: "utf8", env: { ...process.env, npm_execpath: "" } });
const verify = () => node(wt, [VERIFY]);
const engine = (...args) => node(wt, [ENGINE, ...args]);
const gates = () => engine("gates").stdout.trim().split("\n");
const implementLine = () => {
  const res = node(repo, ["--import", pathToFileURL(path.join(base, "fake-gh.mjs")).href, ENGINE, "rungs", "7"]);
  expect(res.status).toBe(0);
  return res.stdout.split("\n").find((l) => l.startsWith("implement #7"));
};

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "record-cli-"));
  repo = path.join(base, "repo");
  fs.mkdirSync(repo);
  fs.writeFileSync(
    path.join(base, "fake-gh.mjs"),
    `import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const real = cp.execFileSync;
cp.execFileSync = (cmd, args, opts) => (cmd === "gh" ? "[]" : real(cmd, args, opts));
syncBuiltinESMExports();
`,
  );
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, review: "local", verify: { steps: ["step"] } }));
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "t", version: "1.0.0", scripts: { step: "node step.cjs" } }));
  fs.writeFileSync(path.join(repo, "step.cjs"), "");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  wt = path.join(base, "worktrees", "feat-7-x");
  git(repo, "worktree", "add", "-q", "-b", "feat/7-x", wt);
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe("the implement rung follows the record for the head", () => {
  it("un-ticked with commits and no record, ticked with one, un-ticked by the next commit", () => {
    commit("a.txt");
    expect(implementLine()).toContain("(not recorded for the head: npm run verify; /code-review");

    expect(verify().status).toBe(0);
    expect(engine("reviewed", head()).status).toBe(0);
    expect(implementLine()).toMatch(/ {2}✔$/);

    commit("b.txt");
    expect(implementLine()).toContain("(not recorded for the head: npm run verify; /code-review");
  });
});

describe("worktree.mjs gates", () => {
  it("names each gate, exits 0 only with both, and the record never dirties the tree", () => {
    commit("a.txt");
    expect(gates()).toEqual(["verify: missing", "review: missing"]);
    verify();
    expect(gates()).toEqual(["verify: recorded", "review: missing"]);
    expect(engine("gates").status).toBe(1);
    engine("reviewed", head());
    expect(gates()).toEqual(["verify: recorded", "review: recorded"]);
    expect(engine("gates").status).toBe(0);
    expect(git(wt, "status", "--porcelain")).toBe("");
  });

  it("uncommitted changes are not covered by the record", () => {
    verify();
    engine("reviewed", head());
    fs.writeFileSync(path.join(wt, "pending.txt"), "");
    const res = engine("gates");
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/uncommitted changes/);
  });

  it("an unreadable record is no record, and the next gate replaces it", () => {
    verify();
    const file = path.resolve(wt, git(wt, "rev-parse", "--git-path", "chain-gates.json"));
    for (const text of ["{", "null", "[]", '{"verify":null}']) {
      fs.writeFileSync(file, text);
      expect(gates()).toEqual(["verify: missing", "review: missing"]);
    }
    verify();
    expect(gates()[0]).toBe("verify: recorded");
  });
});

describe("verify records only what it proved", () => {
  const step = (code) => commit("step.cjs", code);

  it("a failing step records nothing", () => {
    step("process.exit(3)");
    expect(verify().status).toBe(3);
    expect(gates()[0]).toBe("verify: missing");
  });

  it("a dirty tree passes but records nothing, and says so", () => {
    fs.writeFileSync(path.join(wt, "pending.txt"), "");
    const res = verify();
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/not recorded: .*uncommitted changes/);
    fs.rmSync(path.join(wt, "pending.txt"));
    expect(gates()[0]).toBe("verify: missing");
  });

  it("changes committed while the steps ran were not what was verified", () => {
    step(`require("fs").writeFileSync("late.txt", "");
const git = (...a) => require("child_process").execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a]);
git("add", "-A"); git("commit", "-q", "-m", "late");`);
    const res = verify();
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/not recorded: HEAD moved/);
    expect(gates()[0]).toBe("verify: missing");
  });
});

describe("worktree.mjs reviewed", () => {
  it("refuses a sha that is not the head, so a review of an older commit cannot clear it", () => {
    const old = head();
    commit("a.txt");
    const res = engine("reviewed", old);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/is not HEAD/);
    expect(gates()[1]).toBe("review: missing");
  });

  it("refuses uncommitted changes", () => {
    fs.writeFileSync(path.join(wt, "pending.txt"), "");
    const res = engine("reviewed", head());
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/uncommitted changes/);
  });

  it.each(["", "HEAD", "abc1234"])("needs the full sha, not '%s'", (arg) => {
    expect(engine("reviewed", arg).status).toBe(2);
  });
});
