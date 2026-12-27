// `worktree.mjs finish` as the owner runs it: a refusal exits 3, says what to run, and still ends
// with the rung block. A real repo and worktree; `gh` answered by a preload, so no network.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { fakeGh } from "../fake-gh.mjs";
import { tempDir } from "../test-fixtures.mjs";
import { beforeEach, describe, expect, it } from "../test-kit.mjs";
import { recordGate } from "./record.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");

let base;
let repo;
let tree;
let gh;

const writeConfig = (over = {}) =>
  fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] }, ...over }));

/** Preload that answers `gh`: no pages, `threads` for GraphQL, a pull by its own route, and `pulls` for any other. */
function answerGh(pulls, threads = []) {
  gh = fakeGh(
    base,
    `const pulls = ${JSON.stringify(pulls)};
if (args.includes("--slurp")) return "[[]]";
if (args.includes("graphql")) return ${JSON.stringify(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: threads } } } } }))};
return JSON.stringify(pulls.find((p) => args.some((a) => a.endsWith("/pulls/" + p.number))) ?? pulls);`,
  );
}

beforeEach(() => {
  base = tempDir("finish-cli-");
  repo = path.join(base, "repo");
  tree = path.join(base, "worktrees", "feat-7-x");
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  writeConfig();
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  git("worktree", "add", "-q", "-b", "feat/7-x", tree);
  answerGh([]);
});

const run = (cwd, ...args) =>
  spawnSync(process.execPath, [...gh, ENGINE, "finish", ...args], { cwd, encoding: "utf8" });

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

  describe("a repo with an app environment, its PR already merged", { timeout: 60_000 }, () => {
    let extra;
    const off = () => path.join(base, "off");
    const up = () => fs.existsSync(path.join(base, "up"));
    beforeEach(() => {
      const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      git(base, "clone", "-q", "--bare", repo, "origin.git");
      git(repo, "remote", "add", "origin", path.join(base, "origin.git"));
      git(repo, "push", "-q", "-u", "origin", "main");
      const script = path.join(base, "stack.mjs");
      fs.writeFileSync(script, `import fs from "node:fs";
const at = (name) => ${JSON.stringify(base.replaceAll("\\", "/"))} + "/" + name;
if (process.argv[2] === "start") fs.writeFileSync(at("up"), "");
if (process.argv[2] === "stop") { if (fs.existsSync(at("off"))) { console.error("engine is off"); process.exit(1); } fs.rmSync(at("up"), { force: true }); }
if (process.argv[2] === "status") console.log(JSON.stringify({ up: fs.existsSync(at("up")), services: [] }));`);
      const command = (verb) => ["node", script, verb];
      writeConfig({ environment: { start: command("start"), stop: command("stop"), status: command("status") } });
      const sha = git(tree, "rev-parse", "HEAD");
      answerGh([{ number: 9, state: "closed", merged: true, merged_at: "2026-12-24T10:00:00Z", merge_commit_sha: sha, head: { ref: "feat/7-x", sha }, base: { ref: "main" } }]);
      // Notes the time limit finish gives each command it runs as a process of its own.
      const spy = path.join(base, "spy.mjs");
      fs.writeFileSync(spy, `import cp from "node:child_process"; import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const real = cp.spawnSync;
cp.spawnSync = (cmd, args, opts) => { fs.appendFileSync(${JSON.stringify(path.join(base, "limits"))}, args[1] + " " + opts.timeout + "\\n"); return real(cmd, args, opts); };
syncBuiltinESMExports();`);
      extra = ["--import", pathToFileURL(spy).href];
    });
    const engine = (...args) => spawnSync(process.execPath, [ENGINE, ...args], { cwd: repo, encoding: "utf8" });
    const finish = () => spawnSync(process.execPath, [...gh, ...extra, ENGINE, "finish", "7"], { cwd: repo, encoding: "utf8" });

    it("stops the environment, refuses while it cannot, and is re-run to the end, with no time limit on the cleanup", () => {
      expect(engine("env", "start", tree).status).toBe(0);
      fs.writeFileSync(off(), "");
      const res = finish();
      expect(res.status).toBe(3);
      expect(res.stderr).toMatch(/teardown stopped: .*environment.*did not stop.*engine is off/);
      expect([up(), fs.existsSync(tree)]).toEqual([true, true]);

      fs.rmSync(off());
      const again = finish();
      expect(again.stderr).not.toMatch(/refuse|error/);
      expect(again.status).toBe(0);
      expect([up(), fs.existsSync(tree)]).toEqual([false, false]);
      expect(fs.readFileSync(path.join(base, "limits"), "utf8")).toContain("cleanup 0\n");
    });

    it("refuses to merge a green PR when no check is named and GitHub requires none", () => {
      const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tree, encoding: "utf8" }).trim();
      execFileSync("git", ["push", "-q", "-u", "origin", "feat/7-x"], { cwd: tree, stdio: "ignore" });
      writeConfig({ requiredChecks: [], review: "local" });
      recordGate(tree, "review", sha);
      const pull = { number: 9, state: "open", draft: false, title: "feat: x", head: { ref: "feat/7-x", sha }, base: { ref: "main" } };
      gh = fakeGh(base, `if (call.includes("/merge")) throw new Error("it asked for the merge");
if (args.includes("graphql")) return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } });
if (call.includes("/check-runs")) return JSON.stringify([{ check_runs: [{ id: 1, name: "verify", status: "completed", conclusion: "success" }] }]);
if (call.includes("/status")) return '[{"statuses":[]}]';
if (args.includes("--slurp")) return "[[]]";
if (call.includes("/compare/")) return '{"behind_by":0}';
if (call.includes("/branches/main")) return '{"protected":false}';
return JSON.stringify(call.includes("/pulls/9") ? ${JSON.stringify(pull)} : [${JSON.stringify(pull)}]);`);
      const res = finish();
      expect(res.stderr).toMatch(/refuse: there is no check to wait for/);
      expect(res.status).toBe(3);
      expect(fs.existsSync(tree)).toBe(true);
    });

    it("shows the warning about an environment it did not start", () => {
      fs.writeFileSync(off(), "");
      const res = finish();
      expect(res.status).toBe(0);
      expect(res.stdout).toMatch(/^warn {2}teardown {2}the environment of .*engine is off/m);
      expect(fs.existsSync(tree)).toBe(false);
    });
  });

  describe("worktree.mjs checks, on a repo with its own check names", () => {
    const SHA = "a".repeat(40);
    const run = (name, conclusion, id) => ({ id, name, status: "completed", conclusion, started_at: "2026-12-24T12:00:00Z", check_suite: { id } });
    const LINT = { required_status_checks: { contexts: ["Lint"], checks: [] } };
    /** What GitHub answers, by route: a ready PR on the sha, classic protection and no ruleset. */
    const check = ({ runs, protection = LINT, draft = false }) => {
      gh = fakeGh(base, `const answers = ${JSON.stringify([
        ["/rules/branches/", [[]]],
        ["/branches/main", { protected: true, protection }],
        [`/commits/${SHA}/pulls`, [[{ number: 9, state: "open", draft, head: { sha: SHA } }]]],
        ["/issues/9/events", [[]]],
        ["/actions/runs", [{ workflow_runs: [] }]],
        ["/check-runs", [{ check_runs: runs }]],
        [`/commits/${SHA}/status`, [{ statuses: [] }]],
      ])};
const hit = answers.find(([part]) => call.includes(part));
if (!hit) throw new Error("unexpected gh " + call);
return JSON.stringify(hit[1]);`);
      return spawnSync(process.execPath, [...gh, ENGINE, "checks", SHA], { cwd: repo, encoding: "utf8" });
    };

    it("passes with config alone, and reads classic protection", () => {
      writeConfig({ requiredChecks: ["Build / web"] });
      const res = check({ runs: [run("Build / web", "success", 1), run("Lint", "skipped", 2)] });
      expect(res.stdout).toBe("ok: Build / web passed; Lint was skipped on the ready PR\n");
      expect(res.status).toBe(0);
    });

    it("waits for what only classic protection requires, and for a draft's skipped check", () => {
      writeConfig({ requiredChecks: ["Build / web"] });
      const missing = check({ runs: [run("Build / web", "success", 1)] });
      expect([missing.status, missing.stdout]).toEqual([3, "wait: no Lint run yet\n"]);
      const draft = check({ runs: [run("Build / web", "success", 1), run("Lint", "skipped", 2)], draft: true });
      expect(draft.stdout).toMatch(/^wait: Lint was skipped/);
    });

    it("refuses when no check is named and none is required", () => {
      writeConfig({ requiredChecks: [] });
      const res = check({ runs: [run("Build / web", "success", 1)], protection: { required_status_checks: { contexts: [], checks: [] } } });
      expect(res.status).toBe(3);
      expect(res.stdout).toMatch(/^fail: there is no check to wait for/);
    });
  });

  describe("a dirty worktree in local mode (read from worktree.config.json)", () => {
    const pull = { number: 9, state: "open", draft: true, head: { ref: "feat/7-x", sha: "a".repeat(40) }, base: { ref: "main" } };
    const FIX = "next:   commit and push them (a new head needs its own review on record, or an owner waiver: docs/agents/copilot-review.md)";
    const refuse = (threads) => {
      writeConfig({ review: "local" });
      answerGh([pull], threads);
      fs.writeFileSync(path.join(tree, "stray.txt"), "x");
      const res = run(repo, "7");
      expect(res.status).toBe(3);
      expect(res.stderr).toMatch(/uncommitted or untracked files/);
      return res.stderr;
    };

    it("is not sent to a review station when every thread is resolved", () => {
      expect(refuse([{ isResolved: true }])).toContain(`${FIX}, then node scripts/worktree.mjs finish 7`);
    });

    it("is sent there when a thread is open", () => {
      expect(refuse([{ isResolved: false }])).toContain(`${FIX}, /resolve-review-suggestions 9, then node scripts/worktree.mjs finish 7`);
    });
  });
});
