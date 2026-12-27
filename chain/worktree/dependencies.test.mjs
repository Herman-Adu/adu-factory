// installAfterPull on a real repo with two commits. The package managers are stand-ins that note how they were called.
import { execFileSync } from "node:child_process";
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
    else fs.writeFileSync(path.join(repo, name), text);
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
    expect(install(before, after)).toEqual({ ok: true, detail: `${lockfile} changed: ran ${command}` });
    expect(managers.ran()).toEqual([`${command} in repo`]);
    expect(said).toEqual([`${lockfile} changed: ${command} in ${repo}`]);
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
    expect([r.ok, r.detail]).toEqual([false, "package-lock.json changed, but npm ci exited 7"]);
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
    expect(r.detail).toMatch(/^yarn\.lock changed, but nothing was installed: cannot tell which package manager/);
    expect(managers.ran()).toEqual([]);
  });

  it("installs when the commit it was on cannot be read any more", () => {
    commit(NPM);
    beforePull(repo);
    fs.writeFileSync(path.join(repo, ".git", "chain-install-from"), "1".repeat(40));
    expect(run().ok).toBe(true);
  });
});
