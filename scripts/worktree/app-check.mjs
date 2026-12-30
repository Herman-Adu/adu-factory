// Whether what a branch changed has to be seen running, and whether it was. A ticket only predicts what will change, so start-work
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

// In the worktree's own git dir, like the gates' record. It outlives a `dev stop`: the app was seen all the same.
const recordPath = (dir) => gitPath(dir, "chain-app-seen.json");

function readSeen(dir) {
  try {
    const { dev, env } = JSON.parse(fs.readFileSync(recordPath(dir), "utf8"));
    return { dev, env };
  } catch {
    return {}; // none, or unreadable: nothing was seen
  }
}

/**
 * Record that this came up healthy in the worktree `dir`.
 * @param {"dev"|"env"} what  the command that started it
 */
export const recordSeen = (dir, what) => fs.writeFileSync(recordPath(dir), `${JSON.stringify({ ...readSeen(dir), [what]: new Date().toISOString() })}\n`);

// ---- The check ----------------------------------------------------------------------------------

/** Every path the branch changed since it left `baseRef`: a moved file's old path too, and no name quoted. */
const changedFiles = (dir, baseRef) => gitRaw(dir, ["diff", "--name-only", "--no-renames", "-z", `${baseRef}...HEAD`]).split("\0").filter(Boolean);

/**
 * What the branch in `dir` still has to be seen in. Null when the repo starts nothing; else `changed` says whether the app or its
 * environment changed, and `missing` what to start and why, null when that has been up.
 * @param {object} config   worktree.config.json, parsed
 * @param {string} dir      the worktree
 * @param {string} baseRef  e.g. origin/main
 * @returns {{ changed: boolean, missing: string | null } | null}
 */
export function checkApp(config, dir, baseRef) {
  const hasServers = serversOf(config) !== null;
  if (!hasServers && !config.environment) return null;
  const files = changedFiles(dir, baseRef);
  const inEnvironment = environmentFile(config, files);
  const inApp = firstMatch(files, config.appPaths ?? ["**"]);
  const seen = readSeen(dir);
  const start = (what) => `node scripts/worktree.mjs ${what} start "${dir}", then check the pages it changes`;
  let missing = null;
  if (inEnvironment !== undefined && !seen.env) missing = `${inEnvironment} is part of the environment, which has not been up here: ${start("env")}`;
  else if (inApp !== undefined && !seen.dev && !seen.env) {
    const why = config.appPaths ? "" : " (worktree.config.json has no appPaths, so every file is)";
    missing = `${inApp} is part of the app${why}, and no server has been up here: ${start(hasServers ? "dev" : "env")}`;
  }
  return { changed: inEnvironment !== undefined || inApp !== undefined, missing };
}

/** The top of the worktree that `cwd` is in, as this system writes paths. */
export const worktreeTop = (cwd) => fs.realpathSync.native(git(cwd, ["rev-parse", "--show-toplevel"]));
