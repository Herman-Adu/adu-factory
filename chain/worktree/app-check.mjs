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

/** What an environment started now is made from: the commit, and the files that differ from it. Read it before the start, which can take minutes. */
export const sourceOf = (dir) => ({
  head: git(dir, ["rev-parse", "HEAD"]),
  uncommitted: gitRaw(dir, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"]).split("\0").filter(Boolean).map((entry) => entry.slice(3)),
});

/** Record that the environment came up healthy in the worktree `dir`, made from `source` (sourceOf). */
export const recordEnvironment = (dir, source) => write(dir, { env: { at: new Date().toISOString(), ...source } });

// ---- The check ----------------------------------------------------------------------------------

/** Every path that differs over `range`: a moved file's old path too, and no name quoted. */
const changedFiles = (dir, range) => gitRaw(dir, ["diff", "--name-only", "--no-renames", "-z", range]).split("\0").filter(Boolean);

/** Those of `files` that the environment was not started with as they are committed now; all of them when it never was, or from a commit that is gone. */
function notInEnvironment(dir, files, env) {
  if (!env) return files;
  try {
    const other = new Set([...env.uncommitted, ...changedFiles(dir, `${env.head}..HEAD`)]);
    return files.filter((f) => other.has(f));
  } catch {
    return files;
  }
}

/**
 * What still has to be started for what the branch in `dir` changed. Null when the repo starts nothing; else `changed` says whether the
 * app or its environment changed, and `missing` what to start and why, null when nothing is. Containers may hold a copy of the files, so
 * only a start with the change in it counts; a dev server follows the files, so one start is enough. With dev servers in the config
 * they show the app, not the environment, which may hold no more than a database.
 * @param {object} config   worktree.config.json, parsed
 * @param {string} dir      the worktree
 * @param {string} baseRef  e.g. origin/main
 * @returns {{ changed: boolean, missing: string | null } | null}
 */
export function checkApp(config, dir, baseRef) {
  const hasServers = serversOf(config) !== null;
  if (!hasServers && !config.environment) return null;
  const files = changedFiles(dir, `${baseRef}...HEAD`);
  const appFile = (among) => firstMatch(among, config.appPaths ?? ["**"]);
  const seen = readSeen(dir);
  const unseen = notInEnvironment(dir, files, seen.env);
  const command = (what) => `node scripts/worktree.mjs ${what} start "${dir}"`;
  const notStarted = `the environment has not been started here with that commit: ${command("env")}`;

  const missing = [];
  const inEnvironment = environmentFile(config, unseen);
  if (inEnvironment !== undefined) missing.push(`${inEnvironment} is part of the environment, and ${notStarted}`);
  const inApp = appFile(hasServers ? (seen.dev ? [] : files) : unseen);
  // With no dev servers, the one start named above is for the app too.
  if (inApp !== undefined && (hasServers || inEnvironment === undefined)) {
    const why = config.appPaths ? "" : " (worktree.config.json has no appPaths, so every file is)";
    missing.push(`${inApp} is part of the app${why}, and ${hasServers ? `no server has been up here: ${command("dev")}` : notStarted}`);
  }
  return {
    changed: environmentFile(config, files) !== undefined || appFile(files) !== undefined,
    missing: missing.length > 0 ? `${missing.join("; ")}, then check the pages it changes` : null,
  };
}
