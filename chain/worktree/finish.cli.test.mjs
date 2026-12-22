// `worktree.mjs finish` as the owner runs it: a refusal exits 3, says what to run, and still ends
// with the rung block. A real repo and worktree; `gh` answered by a preload, so no network.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "../test-kit.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");

let base;
let repo;
let tree;

const writeConfig = (over = {}) =>
  fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] }, ...over }));

/** Preload that answers `gh`: no pages, `threads` for GraphQL, a pull by its own route, and `pulls` for any other. */
function fakeGh(pulls, threads = []) {
  fs.writeFileSync(
    path.join(base, "fake-gh.mjs"),
    `import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const real = cp.execFileSync;
const pulls = ${JSON.stringify(pulls)};
cp.execFileSync = (cmd, args, opts) => {
  if (cmd !== "gh") return real(cmd, args, opts);
  if (args.includes("--slurp")) return "[[]]";
  if (args.includes("graphql")) return ${JSON.stringify(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: threads } } } } }))};
  return JSON.stringify(pulls.find((p) => args.some((a) => a.endsWith("/pulls/" + p.number))) ?? pulls);
};
syncBuiltinESMExports();
`,
  );
}

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "finish-cli-"));
  repo = path.join(base, "repo");
  tree = path.join(base, "worktrees", "feat-7-x");
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  writeConfig();
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  git("worktree", "add", "-q", "-b", "feat/7-x", tree);
  fakeGh([]);
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

const run = (cwd, ...args) =>
  spawnSync(process.execPath, ["--import", pathToFileURL(path.join(base, "fake-gh.mjs")).href, ENGINE, "finish", ...args], { cwd, encoding: "utf8" });

describe("worktree.mjs finish", () => {
  it("refuses from inside the worktree it would remove, names the command, and still prints the rung block", () => {
    const res = run(tree, "7");
    expect(res.status).toBe(3);
    expect(res.stderr).toMatch(/refuse: cwd .* is a linked worktree/);
    expect(res.stderr).toContain("node scripts/worktree.mjs finish 7");
    expect(res.stdout).toContain("Rungs for Issue 7");
    expect(fs.existsSync(tree)).toBe(true);
  });

  it("refuses when the main checkout is not on main", () => {
    execFileSync("git", ["checkout", "-q", "-b", "other"], { cwd: repo });
    const res = run(repo, "7");
    expect(res.status).toBe(3);
    expect(res.stderr).toMatch(/is on other, not main/);
  });

  it("refuses a missing or malformed issue number with usage", () => {
    const res = run(repo, "seven");
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/usage: finish <issue-number>/);
  });

  it("a branch with no PR stops at make-pr", () => {
    const res = run(repo, "7");
    expect(res.status).toBe(3);
    expect(res.stderr).toMatch(/feat\/7-x has no PR/);
    expect(res.stdout).toContain("Rungs for Issue 7");
  });

  describe("a dirty worktree in local mode (read from worktree.config.json)", () => {
    const pull = { number: 9, state: "open", draft: true, head: { ref: "feat/7-x", sha: "a".repeat(40) }, base: { ref: "main" } };
    const refuse = (threads) => {
      writeConfig({ review: "local" });
      fakeGh([pull], threads);
      fs.writeFileSync(path.join(tree, "stray.txt"), "x");
      const res = run(repo, "7");
      expect(res.status).toBe(3);
      expect(res.stderr).toMatch(/uncommitted or untracked files/);
      return res.stderr;
    };

    it("is not sent to a review station when every thread is resolved", () => {
      expect(refuse([{ isResolved: true }])).toContain("next:   commit and push them, then node scripts/worktree.mjs finish 7");
    });

    it("is sent there when a thread is open", () => {
      expect(refuse([{ isResolved: false }])).toContain("next:   commit and push them, /resolve-review-suggestions 9, then node scripts/worktree.mjs finish 7");
    });
  });
});
