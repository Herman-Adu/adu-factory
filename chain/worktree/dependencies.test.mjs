// installAfterPull on a real repo, each pull played by a commit. The package managers are stand-ins that note how they were called.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { fakeManagers } from "../fake-bin.mjs";
import { tempDir } from "../test-fixtures.mjs";
import { beforeEach, describe, expect, it } from "../test-kit.mjs";
import { beforePull, installAfterPull } from "./dependencies.mjs";

const PNPM = "pnpm install --frozen-lockfile --config.confirmModulesPurge=false";
const environment = { ...process.env };
let managers;
let repo;
let said;

const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
/** One more commit, as a pull would bring it. */
const commit = (files) => {
  for (const [name, text] of Object.entries(files)) {
    if (text === null) fs.rmSync(path.join(repo, name));
    else {
      fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
      fs.writeFileSync(path.join(repo, name), text);
    }
  }
  git("add", "-A");
  git("commit", "-q", "-m", "x");
};
const run = () => installAfterPull(repo, (line) => said.push(line));
/** What it says in a repo with the files `before`, when the pull changes them as `after` says. */
const install = (before, after) => {
  commit(before);
  beforePull(repo);
  commit(after);
  return run();
};
const NPM = { "package-lock.json": "{}" };
const NPM_2 = { "package-lock.json": "{ }" };

beforeEach(() => {
  const base = tempDir("dependencies-");
  repo = path.join(base, "repo");
  fs.mkdirSync(repo);
  git("init", "-q");
  said = [];
  managers = fakeManagers(path.join(base, "bin"), ["npm", "pnpm", "yarn"]);
  Object.assign(process.env, environment); // the stand-ins of the test before are off PATH again
  Object.assign(process.env, managers.env);
});

describe("installAfterPull", () => {
  it.each([
    { what: "npm", before: NPM, after: NPM_2, lockfile: "package-lock.json", command: "npm ci" },
    { what: "pnpm", before: { "pnpm-lock.yaml": "a" }, after: { "pnpm-lock.yaml": "b" }, lockfile: "pnpm-lock.yaml", command: PNPM },
    { what: "yarn", before: { "yarn.lock": "a" }, after: { "yarn.lock": "b" }, lockfile: "yarn.lock", command: "yarn install --frozen-lockfile" },
    { what: "pnpm, moved to from npm", before: NPM, after: { "package-lock.json": null, "pnpm-lock.yaml": "b" }, lockfile: "pnpm-lock.yaml", command: PNPM },
  ])("installs with $what, and says so first", ({ before, after, lockfile, command }) => {
    expect(install(before, after)).toEqual({ ok: true, detail: `ran ${command} for ${lockfile}` });
    expect(managers.ran()).toEqual([`${command} in repo`]);
    expect(said).toEqual([`${command} in ${repo}, for ${lockfile}`]);
  });

  it.each([
    { what: "no lockfile changed", before: NPM, after: { "package.json": "{}" } },
    { what: "only another manager's leftover changed", before: { ...NPM, "yarn.lock": "a" }, after: { "yarn.lock": "b" } },
    { what: "the lockfile is gone", before: NPM, after: { "package-lock.json": null } },
  ])("does not when $what", ({ before, after }) => {
    expect(install(before, after)).toBeNull();
    expect(managers.ran()).toEqual([]);
  });

  it("once installed, the next pull starts from there", () => {
    install(NPM, NPM_2);
    beforePull(repo);
    commit({ "README.md": "x" });
    expect(run()).toBeNull();
    expect(managers.ran()).toEqual(["npm ci in repo"]);
  });

  it("a failed install gives the exit code and the end of what was printed, and is made up for even when the lockfile changed back", () => {
    managers.failing(true);
    const r = install(NPM, NPM_2);
    expect([r.ok, r.detail]).toEqual([false, "npm ci for package-lock.json exited 7"]);
    expect(r.output.split("\n")).toEqual(Array.from({ length: 20 }, (_, i) => `line ${i + 11}`));

    managers.failing(false);
    beforePull(repo);
    commit(NPM);
    expect(run().ok).toBe(true);
    beforePull(repo);
    expect(run()).toBeNull();
  });

  it("a run cut off between the pull and the install is made up for by the next one", () => {
    commit(NPM);
    beforePull(repo);
    commit(NPM_2);
    beforePull(repo); // the re-run, whose own pull brings nothing
    expect(run().ok).toBe(true);
  });

  it("a repo that does not say which manager it uses is a problem, not a guess", () => {
    const r = install({ "pnpm-lock.yaml": "a" }, { "yarn.lock": "b" });
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/^nothing was installed in .*: cannot tell which package manager/);
    expect(managers.ran()).toEqual([]);
  });

  /** A pnpm repo with a package, a project of its own in it, and the folders that managers and builds make. */
  const FOLDERS = ["node_modules", "apps/x/node_modules", "apps/x/.next/node_modules", "tools/own/node_modules"];
  const pnpmLock = (version) => ({ "pnpm-lock.yaml": `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      a:\n        version: ${version}\n\n  apps/x: {}\n\npackages:\n\n  a@${version}:\n    resolution: {}\n` });
  const PNPM_1 = pnpmLock(1);
  const PNPM_2 = pnpmLock(2);
  const withFolders = (lock = PNPM_1) => {
    for (const dir of FOLDERS) fs.mkdirSync(path.join(repo, dir, "dep"), { recursive: true });
    for (const dir of FOLDERS) fs.writeFileSync(path.join(repo, dir, "dep", "index.js"), "");
    commit({ ...lock, ".gitignore": "node_modules\n.next\n", "apps/x/package.json": "{}", "tools/own/package.json": "{}", "tools/own/yarn.lock": "" });
  };
  const left = () => FOLDERS.filter((dir) => fs.existsSync(path.join(repo, dir)));
  const note = () => path.join(repo, ".git", "chain-install-from");
  /** The run after one that failed. */
  const retry = (after = PNPM_2) => {
    beforePull(repo);
    commit(after);
    managers.failing(true);
    run();
    expect(left()).toEqual(FOLDERS);
    managers.failing(false);
    beforePull(repo);
    return run();
  };

  it("after an install that did not finish, first deletes the node_modules of the root and its packages, and no other", () => {
    withFolders();
    expect(retry().ok).toBe(true);
    expect(left()).toEqual(["apps/x/.next/node_modules", "tools/own/node_modules"]);
    expect(said.at(-3)).toMatch(/did not finish.*: apps\/x\/node_modules, node_modules$/);
    expect(said.at(-2)).toMatch(/^not deleted.*: tools\/own\/node_modules$/);
  });

  it("a stray lockfile does not make a pnpm package another project", () => {
    withFolders();
    commit({ "apps/x/yarn.lock": "" });
    retry();
    expect(left()).not.toContain("apps/x/node_modules");
  });

  it("with yarn, whose lockfile names no packages, goes by a lockfile of its own", () => {
    withFolders({ "yarn.lock": "a" });
    retry({ "yarn.lock": "b" });
    expect(left()).toEqual(["apps/x/.next/node_modules", "tools/own/node_modules"]);
  });

  it("an install that another finish came by during still leaves one owed, for which nothing is deleted", () => {
    withFolders();
    beforePull(repo);
    commit(PNPM_2);
    managers.during(`require("fs").writeFileSync(${JSON.stringify(note())}, "unfinished ${process.pid} again")`);
    expect(run().ok).toBe(true);
    managers.during("");
    beforePull(repo);
    expect(run().ok).toBe(true);
    expect(left()).toEqual(FOLDERS);
    beforePull(repo);
    expect(run()).toBeNull();
  });

  it("leaves a node_modules outside the repo that a link leads to", () => {
    withFolders();
    const outside = path.join(repo, "..", "outside");
    fs.renameSync(path.join(repo, "apps", "x"), outside);
    fs.symlinkSync(outside, path.join(repo, "apps", "x"), "junction");
    expect(retry().ok).toBe(true);
    expect(fs.existsSync(path.join(outside, "node_modules", "dep", "index.js"))).toBe(true);
  });

  it("leaves the deleting to npm, whose install does it", () => {
    withFolders(NPM);
    fs.writeFileSync(note(), "unfinished 999999");
    expect(run().ok).toBe(true);
    expect(left()).toEqual(FOLDERS);
  });

  it("touches nothing while another finish installs, and that one does not settle what this one owes", () => {
    withFolders();
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "worktree.mjs"], { stdio: "ignore" });
    try {
      fs.writeFileSync(note(), `unfinished ${other.pid}`);
      // Again, too: its own advice is to re-run.
      for (const r of [run(), run()]) {
        expect(r.ok).toBe(false);
        expect(r.detail).toContain(`another finish (pid ${other.pid}) is installing there now`);
      }
      expect([left(), managers.ran()]).toEqual([FOLDERS, []]);
      expect(fs.readFileSync(note(), "utf8")).toBe(`unfinished ${other.pid} again\n`);
    } finally {
      other.kill();
    }
  });

  it("nor while the install of a finish that was killed alone goes on", { skip: process.platform !== "win32" && "an orphan gets another parent there" }, () => {
    withFolders();
    // A process that starts one with the install's command line, says its pid, and is gone.
    const orphan = `const c = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", ${JSON.stringify(PNPM)}], { detached: true, stdio: "ignore" }); c.unref(); console.log(process.pid + " " + c.pid);`;
    const [gone, child] = execFileSync(process.execPath, ["-e", orphan], { encoding: "utf8" }).trim().split(" ").map(Number);
    try {
      fs.writeFileSync(note(), `unfinished ${gone}`);
      expect(run().detail).toContain(`another finish (pid ${gone}) is installing there now`);
      expect(left()).toEqual(FOLDERS);
    } finally {
      process.kill(child);
    }
  });

  it.each([
    { what: "is no finish", written: () => new Date() },
    { what: "started after the note was written", args: ["worktree.mjs"], written: () => new Date(Date.now() - 3_600_000) },
  ])("does not wait for a program that got the pid of a finish that is gone, and $what", ({ args = [], written }) => {
    withFolders();
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", ...args], { stdio: "ignore" });
    try {
      fs.writeFileSync(note(), `unfinished ${other.pid}`);
      fs.utimesSync(note(), written(), written());
      expect(run().ok).toBe(true);
    } finally {
      other.kill();
    }
  });

  it.each([
    { what: "is of a commit that cannot be read any more", spoil: () => fs.writeFileSync(note(), "1".repeat(40)) },
    { what: "was dropped by another finish", spoil: () => fs.rmSync(note()) },
    { what: "cannot be read or written", spoil: () => { fs.rmSync(note()); fs.mkdirSync(note()); } },
  ])("installs, and deletes nothing, when the note $what", ({ spoil }) => {
    withFolders();
    beforePull(repo);
    spoil();
    expect(run().ok).toBe(true);
    expect(left()).toEqual(FOLDERS);
  });

  it("a note that cannot be written does not stop the pull", () => {
    commit(NPM);
    fs.mkdirSync(note());
    beforePull(repo);
  });
});
