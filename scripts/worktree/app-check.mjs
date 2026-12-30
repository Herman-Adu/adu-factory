// Whether what a branch changed needs a running app, and whether one has been up. A ticket only predicts what will change, so start-work
// can start too little; the `implement` rung and `cleared` ask here, from the real diff.

import fs from "node:fs";

import { git, gitPath, gitRaw } from "./git.mjs";
import { globToRegExp } from "./glob.mjs";
import { serversOf } from "./servers.mjs";

/** The first of `files` that one of `patterns` matches. */
function firstMatch(files, patterns) {
  const res = patterns.map(globToRegExp);
  return files.find((f) => res.some((r) => r.test(f)));
}

/** The first file that is part of how the environment is built or run (`environment.paths`); undefined when there is none. */
export const environmentFile = ({ environment }, files) => (environment ? firstMatch(files, environment.paths) : undefined);

// ---- The record: what has been up and healthy in this worktree --------------------------------

// In the worktree's own git dir, like the gates' record. It outlives a `dev stop`: the app was up all the same.
const recordPath = (dir) => gitPath(dir, "chain-app-seen.json");

function readSeen(dir) {
  try {
    const { dev, env } = JSON.parse(fs.readFileSync(recordPath(dir), "utf8"));
    return { dev, env };
  } catch {
    return {}; // none, or unreadable: nothing was seen
  }
}

const write = (dir, seen) => fs.writeFileSync(recordPath(dir), `${JSON.stringify({ ...readSeen(dir), ...seen })}\n`);

/** Record that the dev servers came up healthy in the worktree `dir`. */
export const recordServers = (dir) => write(dir, { dev: { at: new Date().toISOString() } });

/**
 * The same for its environment, with the commit it was built from, and whether it serves pages or only what the app needs, such as a database.
 * @param {{ url: string | null }[]} services  as its status gives them
 */
export const recordEnvironment = (dir, services) =>
  write(dir, { env: { at: new Date().toISOString(), head: git(dir, ["rev-parse", "HEAD"]), page: services.some((s) => /^https?:/.test(s.url ?? "")) } });

// ---- The check ----------------------------------------------------------------------------------

/** Every path that differs over `range`: a moved file's old path too, and no name quoted. */
const changedFiles = (dir, range) => gitRaw(dir, ["diff", "--name-only", "--no-renames", "-z", range]).split("\0").filter(Boolean);

/** Those of `files` that changed since the environment was last started; all of them when it never was, or from a commit that is gone. */
function sinceStart(dir, files, env) {
  if (!env) return files;
  try {
    const later = new Set(changedFiles(dir, `${env.head}..HEAD`));
    return files.filter((f) => later.has(f));
  } catch {
    return files;
  }
}

/**
 * What the branch in `dir` still has to be started for. Null when the repo starts nothing; else `changed` says whether the app or its
 * environment changed, and `missing` what to start and why, null when that has been up. Containers show what they were built from, so a
 * later change to that needs another start; a dev server follows the files, so one start is enough.
 * @param {object} config   worktree.config.json, parsed
 * @param {string} dir      the worktree
 * @param {string} baseRef  e.g. origin/main
 * @returns {{ changed: boolean, missing: string | null } | null}
 */
export function checkApp(config, dir, baseRef) {
  const hasServers = serversOf(config) !== null;
  if (!hasServers && !config.environment) return null;
  const files = changedFiles(dir, `${baseRef}...HEAD`);
  const inApp = firstMatch(files, config.appPaths ?? ["**"]);
  const seen = readSeen(dir);
  const start = (what) => `node scripts/worktree.mjs ${what} start "${dir}", then check the pages it changes`;
  const appUp = seen.dev || (seen.env && (seen.env.page || !hasServers));
  const stale = environmentFile(config, sinceStart(dir, files, seen.env));
  let missing = null;
  if (stale !== undefined) missing = `${stale} is part of the environment, which has not been started here since it changed: ${start("env")}`;
  else if (inApp !== undefined && !appUp) {
    const why = config.appPaths ? "" : " (worktree.config.json has no appPaths, so every file is)";
    missing = `${inApp} is part of the app${why}, and no server has been up here: ${start(hasServers ? "dev" : "env")}`;
  }
  return { changed: environmentFile(config, files) !== undefined || inApp !== undefined, missing };
}
