// installAfterPull on a real repo with two commits. The package managers are stand-ins that note how they were called.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { fakeBin } from "../fake-bin.mjs";
import { tempDir } from "../test-fixtures.mjs";
import { beforeEach, describe, expect, it } from "../test-kit.mjs";
import { installAfterPull } from "./dependencies.mjs";

const PNPM = "pnpm install --frozen-lockfile --config.confirmModulesPurge=false";
const environment = { ...process.env };
let bin;
let repo;

beforeEach(() => {
  const base = tempDir("dependencies-");
  bin = path.join(base, "bin");
  repo = path.join(base, "repo");
  fs.mkdirSync(repo);
  Object.assign(process.env, environment); // the stand-ins of the test before are off PATH again
  Object.assign(process.env, fakeBin(bin, ["npm", "pnpm", "yarn"], `const fs = require("fs"), path = require("path");
fs.appendFileSync(path.join(__dirname, "ran.log"), process.argv.slice(2).join(" ") + " in " + path.basename(process.cwd()) + "\\n");
if (fs.existsSync(path.join(__dirname, "fail"))) { for (let i = 1; i <= 30; i++) console.log("line " + i); process.exit(7); }`));
});

const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (files) => {
  for (const [name, text] of Object.entries(files)) {
    if (text === null) fs.rmSync(path.join(repo, name));
    else fs.writeFileSync(path.join(repo, name), text);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "x");
};
/** What it says in a repo with the files `before`, moved on by a commit that changes them as `after` says. */
const install = (before, after) => {
  git("init", "-q");
  commit(before);
  const from = git("rev-parse", "HEAD");
  commit(after);
  return installAfterPull(repo, from);
};
const ran = () => (fs.existsSync(path.join(bin, "ran.log")) ? fs.readFileSync(path.join(bin, "ran.log"), "utf8").trim().split("\n") : []);

describe("installAfterPull", () => {
  it.each([
    { what: "npm", before: { "package-lock.json": "{}" }, after: { "package-lock.json": "{ }" }, lockfile: "package-lock.json", command: "npm ci" },
    { what: "pnpm", before: { "pnpm-lock.yaml": "a" }, after: { "pnpm-lock.yaml": "b" }, lockfile: "pnpm-lock.yaml", command: PNPM },
    { what: "yarn", before: { "yarn.lock": "a" }, after: { "yarn.lock": "b" }, lockfile: "yarn.lock", command: "yarn install --frozen-lockfile" },
    { what: "pnpm, moved to from npm", before: { "package-lock.json": "{}" }, after: { "package-lock.json": null, "pnpm-lock.yaml": "b" }, lockfile: "pnpm-lock.yaml", command: PNPM },
  ])("installs with $what", ({ before, after, lockfile, command }) => {
    expect(install(before, after)).toEqual({ lockfile, command, problem: null });
    expect(ran()).toEqual([`${command} in repo`]);
  });

  it.each([
    { what: "no lockfile changed", before: { "package-lock.json": "{}" }, after: { "package.json": "{}" } },
    { what: "only another manager's leftover changed", before: { "package-lock.json": "{}", "yarn.lock": "a" }, after: { "yarn.lock": "b" } },
    { what: "the lockfile is gone", before: { "package-lock.json": "{}" }, after: { "package-lock.json": null } },
  ])("does not when $what", ({ before, after }) => {
    expect(install(before, after)).toBe(null);
    expect(ran()).toEqual([]);
  });

  it("a failed install gives the exit code and the end of what was printed", () => {
    fs.writeFileSync(path.join(bin, "fail"), "");
    const r = install({ "package-lock.json": "{}" }, { "package-lock.json": "{ }" });
    expect(r.problem).toBe("it exited 7");
    expect(r.output.split("\n")).toEqual(Array.from({ length: 20 }, (_, i) => `line ${i + 11}`));
  });

  it("a repo that does not say which manager it uses is a problem, not a guess", () => {
    expect(install({ "pnpm-lock.yaml": "a" }, { "yarn.lock": "b" }).problem).toMatch(/cannot tell which package manager/);
    expect(ran()).toEqual([]);
  });

  it("a commit that cannot be read is a problem, not a crash", () => {
    git("init", "-q");
    commit({ "package-lock.json": "{}" });
    expect(installAfterPull(repo, "0".repeat(40)).problem).toMatch(/bad object/);
  });
});
