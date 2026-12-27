// Which package manager a repo uses, and its commands: the ONE place that is read. The verify
// runner, the engine, the installer, the doctor and the builder's allowed commands all ask here.
// Plain JS with no dependencies, like config.mjs; the factory's view of the types is package-manager.d.mts.

import fs from "node:fs";
import path from "node:path";

const SUPPORTED = /^(npm|pnpm|yarn)(@|$)/;
const LOCKFILES = { "package-lock.json": "npm", "npm-shrinkwrap.json": "npm", "pnpm-lock.yaml": "pnpm", "yarn.lock": "yarn" };

// install: what CI runs, and it fails rather than change the lockfile. setup: the same for a new worktree on a
// machine that has most packages cached. add: adds a dependency. tools: the commands that are this manager's own.
// refresh: install, in a checkout that has a node_modules and with no terminal to ask in.
// refreshDeletes: refresh deletes every node_modules itself.
// ciFreezes: a plain `install` does not change the lockfile when it runs in CI.
const NPM = { name: "npm", install: ["npm", "ci"], setup: ["npm", "ci", "--prefer-offline"], refresh: ["npm", "ci"], refreshDeletes: true, add: ["npm", "install"], tools: ["npm", "npx"], ciFreezes: false };
const PNPM = {
  name: "pnpm", install: ["pnpm", "install", "--frozen-lockfile"], setup: ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"],
  // It stops when it has to recreate node_modules and cannot ask.
  refresh: ["pnpm", "install", "--frozen-lockfile", "--config.confirmModulesPurge=false"],
  refreshDeletes: false,
  add: ["pnpm", "add"], tools: ["pnpm"], ciFreezes: true,
};
const YARN = { name: "yarn", refreshDeletes: false, add: ["yarn", "add"], tools: ["yarn"] };
const YARN_CLASSIC = { ...YARN, install: ["yarn", "install", "--frozen-lockfile"], refresh: ["yarn", "install", "--frozen-lockfile"], setup: ["yarn", "install", "--frozen-lockfile", "--prefer-offline"], ciFreezes: false };
// Yarn 2 and later: the flag has another name, and the cache is always used first. It is the default in CI since 3.0.0.
const YARN_BERRY = { ...YARN, install: ["yarn", "install", "--immutable"], refresh: ["yarn", "install", "--immutable"], setup: ["yarn", "install", "--immutable"], ciFreezes: true };
const YARN_2 = { ...YARN_BERRY, ciFreezes: false };

/** Every command that belongs to one of them. */
export const MANAGER_TOOLS = [...NPM.tools, ...PNPM.tools, "pnpx", ...YARN.tools];

/**
 * `packageManager` in package.json, else the lockfile, else npm. With npm's lockfile beside another's it is npm, as it was
 * before this was read at all (`strayLockfiles` tells). Throws an Error that says what to set when the field names
 * another manager, or there is both a pnpm and a yarn lockfile and none of npm's.
 * @param {(rel: string) => string | null} read text of a file in the repo's root, null when it is absent
 */
export function packageManagerOf(read) {
  const declared = declaredIn(read("package.json"));
  const name = declared === null ? fromLockfile(read) : SUPPORTED.exec(declared)[1];
  if (name === "npm") return NPM;
  if (name === "pnpm") return PNPM;
  return yarnOf(declared, read);
}

/** The same for a directory. */
export const readPackageManager = (dir) =>
  packageManagerOf((rel) => {
    try {
      return fs.readFileSync(path.join(dir, rel), "utf8");
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  });

function declaredIn(text) {
  if (text === null) return null;
  let value;
  try {
    value = JSON.parse(text)?.packageManager;
  } catch (e) {
    throw new Error(`package.json: ${e.message}`);
  }
  if (value === undefined) return null;
  if (typeof value !== "string" || !SUPPORTED.test(value)) throw new Error(`package.json: "packageManager" is ${JSON.stringify(value)}, but only npm, pnpm or yarn is supported`);
  return value;
}

const lockfilesIn = (read) => Object.keys(LOCKFILES).filter((f) => read(f) !== null);

function fromLockfile(read) {
  const found = lockfilesIn(read);
  const names = [...new Set(found.map((f) => LOCKFILES[f]))];
  if (names.length > 1 && !names.includes("npm")) throw new Error(`cannot tell which package manager this repo uses: it has ${found.join(" and ")}. Set "packageManager" in package.json, or delete the lockfile that is not used`);
  return names.includes("npm") ? "npm" : (names[0] ?? "npm");
}

/** The names a lockfile can have: of one manager, or of all. */
export const lockfilesOf = (name) => Object.keys(LOCKFILES).filter((f) => name === undefined || LOCKFILES[f] === name);

/**
 * The folders of a workspace's packages, `.` for the root, as a pnpm lockfile lists them; null when it does not. Of every document
 * in it: pnpm 11 and later can put one before the workspace's own, for its config dependencies and its own version.
 */
export function pnpmPackages(lockfile) {
  const lists = [...lockfile.matchAll(/^importers:\r?\n((?:(?: .*)?\r?\n)*)/gm)].map((m) => m[1]);
  const folders = lists.flatMap((list) => [...list.matchAll(/^ {2}(?! )(['"]?)(.+?)\1:(?: \{\})?\r?$/gm)].map((m) => m[2]));
  return lists.length ? [...new Set(folders)] : null;
}

/** The lockfiles of other managers in a repo that was taken for npm by its lockfile alone. */
export const strayLockfiles = (read) =>
  declaredIn(read("package.json")) === null && packageManagerOf(read).name === "npm" ? lockfilesIn(read).filter((f) => LOCKFILES[f] !== "npm") : [];

/** By the declared version, else by the lockfile: only Yarn 2 and later write a `__metadata` entry. */
function yarnOf(declared, read) {
  const major = /^yarn@[\^~>=v]*(\d+)/.exec(declared ?? "")?.[1];
  if (major === undefined) return /^__metadata:/m.test(read("yarn.lock") ?? "") ? YARN_BERRY : YARN_CLASSIC;
  return Number(major) < 2 ? YARN_CLASSIC : Number(major) === 2 ? YARN_2 : YARN_BERRY;
}

/** A command's words from its tool on: without variables set before it, and with Corepack and a path, version or extension taken off. */
export function ownWords(words) {
  const at = words.findIndex((w) => !/^\w+=/.test(w));
  const own = at === -1 ? [] : words.slice(at);
  if (own[0] === "corepack") own.shift();
  return own.length === 0 ? own : [own[0].replace(/^.*[\\/]/, "").replace(/@.*$/, "").replace(/\.(cmd|exe)$/i, ""), ...own.slice(1)];
}

/** The command that runs a package.json script, `args` reaching the script as they are. */
export const runScript = (pm, script, args = []) => withArgs([pm.name, "run", script], args);

/**
 * `command` with `args` added for the script it runs. npm reads flags itself unless a `--` comes first. pnpm and
 * yarn hand over everything after the script's name, and all but Yarn 1 would hand over that `--` too.
 */
export function withArgs(command, args) {
  if (args.length === 0) return [...command];
  const separator = ["pnpm", "yarn"].includes(ownWords(command)[0]) || command.includes("--") ? [] : ["--"];
  return [...command, ...separator, ...args];
}
