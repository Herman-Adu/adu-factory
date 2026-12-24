// The CLI glue the runner's unit tests inject around: real config read, real `npm run`,
// real exit status. One temp git repo per test.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { fakeBin } from "../fake-bin.mjs";
import { afterEach, beforeEach, describe, expect, it } from "../test-kit.mjs";
import { recordedGates } from "./record.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "verify.mjs");

let repo;
beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "verify-cli-"));
});
afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

function makeRepo(steps, scripts) {
  const git = (...a) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "t", version: "1.0.0", scripts }));
  fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, verify: { steps, env: { SEEN: "yes" } } }));
  fs.mkdirSync(path.join(repo, "sub"));
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
}

// Run from a subdirectory on purpose: the config and the steps must both resolve at the root.
const run = () => spawnSync(process.execPath, [CLI], { cwd: path.join(repo, "sub"), encoding: "utf8", env: { ...process.env, npm_execpath: "" } });
const node = (code) => `node -e "${code}"`;

describe("chain/verify.mjs", () => {
  it("runs the configured steps from the repo root", () => {
    makeRepo(["a", "b"], { a: node("require('fs').writeFileSync('a.txt','')"), b: node("process.exit(process.env.SEEN === 'yes' ? 0 : 9)") });
    const res = run();
    expect(res.status).toBe(0);
    expect(fs.existsSync(path.join(repo, "a.txt"))).toBe(true);
  });

  it("exits with the failing step's status, and names it on stderr", () => {
    makeRepo(["a", "b", "c"], { a: node(""), b: node("process.exit(3)"), c: node("process.exit(0)") });
    const res = run();
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("verify FAILED at step: b");
  });

  it("runs the root's scripts even when started inside a nested package", () => {
    makeRepo(["a"], { a: node("require('fs').writeFileSync('root-ran.txt','')") });
    fs.writeFileSync(
      path.join(repo, "sub", "package.json"),
      JSON.stringify({ name: "nested", version: "1.0.0", scripts: { a: node("require('fs').writeFileSync('nested-ran.txt','')") } }),
    );
    const res = run();
    expect(res.status).toBe(0);
    expect(fs.existsSync(path.join(repo, "root-ran.txt"))).toBe(true);
    expect(fs.existsSync(path.join(repo, "sub", "nested-ran.txt"))).toBe(false);
  });

  it("refuses an unusable config with exit 2", () => {
    makeRepo(["a"], { a: node("") });
    fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ verify: { steps: ["a"] } }));
    const res = run();
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/schemaVersion/);
  });
});

describe("chain/verify.mjs runs the steps with the repo's own package manager", () => {
  const LOG = "require('fs').appendFileSync('ran.log', process.argv.slice(2).join(' ') + '\\n')";
  /** What was run for steps a and b, in a repo with `files`, when `npm_execpath` says who started it. */
  const ran = (files, npm_execpath = "") => {
    const env = fakeBin(path.join(repo, "bin"), ["npm", "pnpm", "yarn"], LOG);
    makeRepo(["a", "b:c"], {});
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(repo, name), text);
    const res = spawnSync(process.execPath, [CLI], { cwd: path.join(repo, "sub"), encoding: "utf8", env: { ...env, npm_execpath } });
    expect(res.status).toBe(0);
    return fs.readFileSync(path.join(repo, "ran.log"), "utf8").trim().split("\n");
  };

  it.each([
    { pm: "npm", files: {} },
    { pm: "npm", files: { "package-lock.json": "{}" } },
    { pm: "pnpm", files: { "pnpm-lock.yaml": "" } },
    { pm: "yarn", files: { "yarn.lock": "" } },
    { pm: "pnpm", files: { "package.json": '{"packageManager":"pnpm@10.0.0"}', "yarn.lock": "" } },
  ])("$pm", ({ pm, files }) => expect(ran(files)).toEqual([`${pm} run a`, `${pm} run b:c`]));

  it("also when another one started it: the repo decides, not npm_execpath", () => {
    expect(ran({ "pnpm-lock.yaml": "" }, "/x/npm/bin/npm-cli.js")).toEqual(["pnpm run a", "pnpm run b:c"]);
  });
  it("an npm repo started by another one runs npm", () => {
    expect(ran({}, "/tmp/xfs-1/yarn")).toEqual(["npm run a", "npm run b:c"]);
  });

  it("a repo that does not tell is refused with exit 2, before anything runs", () => {
    makeRepo(["a"], { a: node("") });
    fs.writeFileSync(path.join(repo, "pnpm-lock.yaml"), "");
    fs.writeFileSync(path.join(repo, "yarn.lock"), "");
    const res = run();
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/pnpm-lock\.yaml and yarn\.lock/);
  });
});

describe("chain/verify.mjs records only what it proved", () => {
  const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
  const recorded = () => recordedGates(repo, [git("rev-parse", "HEAD")]).verify;
  const pending = () => fs.writeFileSync(path.join(repo, "pending.txt"), "");

  it("a pass on a clean tree is recorded for the head", () => {
    makeRepo(["a"], { a: node("") });
    expect(run().stdout).toContain(`verify: recorded for ${git("rev-parse", "HEAD")}`);
    expect(recorded()).toBe(true);
  });

  it("a failing step records nothing", () => {
    makeRepo(["a"], { a: node("process.exit(3)") });
    expect(run().status).toBe(3);
    expect(recorded()).toBe(false);
  });

  it("a failing re-run drops the pass an earlier run recorded for the same head", () => {
    makeRepo(["a"], { a: node("process.exit(require('node:fs').existsSync('.git/fail-now') ? 3 : 0)") });
    expect(run().status).toBe(0);
    expect(recorded()).toBe(true);
    fs.writeFileSync(path.join(repo, ".git", "fail-now"), "");
    expect(run().status).toBe(3);
    expect(recorded()).toBe(false);
  });

  it("refuses to run when the earlier record cannot be dropped", () => {
    makeRepo(["a"], { a: node("console.log('step ran')") });
    fs.mkdirSync(path.join(repo, ".git", "chain-gates.json")); // unwritable on every platform, root included
    const res = run();
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/could not drop the earlier record/);
    expect(res.stdout).not.toContain("step ran");
  });

  it("a dirty tree passes but records nothing, and says so", () => {
    makeRepo(["a"], { a: node("") });
    pending();
    const res = run();
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/not recorded: .*uncommitted changes/);
    expect(recorded()).toBe(false);
  });

  it("an untracked file counts even where git is configured to hide them", () => {
    makeRepo(["a"], { a: node("") });
    git("config", "status.showUntrackedFiles", "no");
    pending();
    expect(run().stdout).toMatch(/not recorded: .*uncommitted changes/);
    expect(recorded()).toBe(false);
  });

  it("a commit made while the steps ran was not what was verified", () => {
    makeRepo(["a"], { a: "git -c user.name=t -c user.email=t@t commit -q --allow-empty -m late" });
    const res = run();
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/not recorded: HEAD moved/);
    expect(recorded()).toBe(false);
  });
});
