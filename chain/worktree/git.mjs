// The one way the files of this directory run git in a given directory.

import { execFileSync } from "node:child_process";
import path from "node:path";

/**
 * git's stdout exactly as printed (file contents must not be trimmed); throws on a non-zero exit. By `-C`, not as the working
 * directory: Windows looks there for a program before the PATH, and a branch can hold a `git.exe`.
 */
export const gitRaw = (cwd, args, opts = {}) => execFileSync("git", ["-C", cwd, ...args], { input: "", encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 120_000, maxBuffer: 64 * 1024 * 1024, ...opts });

/** The same, trimmed: for a sha, a path or a status. */
export const git = (cwd, args) => gitRaw(cwd, args).trim();

/**
 * Where `name` lies in the git dir of the worktree at `cwd`: never in the tree, so it cannot be committed. It goes when the
 * worktree does, but for the names git shares between worktrees, such as those under `info/`, `hooks/` and `logs/`.
 */
export const gitPath = (cwd, name) => path.resolve(cwd, git(process.cwd(), ["-C", cwd, "rev-parse", "--git-path", name]));

/** The top of the worktree that `cwd` is in, as this system writes paths. */
export const worktreeTop = (cwd) => path.resolve(git(cwd, ["rev-parse", "--show-toplevel"]));

/** @typedef {[key: string, value: string][]} GitConfig */

/** The names in the config that applies at `dir` and match `pattern`, lower case but for the part in the middle. */
function configured(dir, pattern) {
  try {
    return [...new Set(gitRaw(dir, ["config", "-z", "--name-only", "--get-regexp", pattern]).split("\0").filter(Boolean))];
  } catch (e) {
    if (e.status !== 1) throw e; // 1: the config names none
    return [];
  }
}

/**
 * What turns off every hook at `dir`, and fsmonitor, which is one too. `hooksPath` covers the hooks directory. Since 2.54 git also
 * takes hooks from its config, and each is switched off by its own name: one switch for a whole event works in 2.56 and not in 2.54.
 * @returns {GitConfig}
 */
const hooksOff = (dir) => [
  ["core.hooksPath", "/dev/null"], ["core.fsmonitor", "false"],
  ...configured(dir, "^hook\\..*\\.event$").map((key) => [key.replace(/event$/, "enabled"), "false"]),
];

/**
 * That, and the programs the config names for the files a branch picks in its own `.gitattributes`: a filter does nothing (so Git LFS
 * leaves its pointers), and git's own three-way merge stands in for a merge driver, with a conflict for a file it cannot merge, such as a binary one. The config is the owner's, but what it names can be a script in the tree.
 * A diff program has no such switch: `git diff` takes `--no-ext-diff --no-textconv`.
 * @returns {GitConfig}
 */
export const programsOff = (dir) => [
  ...hooksOff(dir),
  ...configured(dir, "^filter\\..*\\.(clean|smudge|process)$").map((key) => [key, ""]),
  ...configured(dir, "^filter\\..*\\.required$").map((key) => [key, "false"]),
  ...configured(dir, "^merge\\..*\\.driver$").map((key) => [key, "git merge-file -q %A %O %B || exit 1"]),
];

/**
 * `env` with that config on top of what it already sets. Not by `-c`, which would split a name at an equals sign in it.
 * @param {GitConfig} config
 */
export function withGitConfig(config, env = process.env) {
  const at = Number(env.GIT_CONFIG_COUNT ?? 0);
  const added = config.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${at + i}`, key], [`GIT_CONFIG_VALUE_${at + i}`, value]]);
  return { ...env, GIT_CONFIG_COUNT: String(at + config.length), ...Object.fromEntries(added) };
}

/**
 * `gitRaw` for a command that may set off no hook.
 * @param {string} cwd
 * @param {string[]} args
 * @param {{ input?: string, timeout?: number, of?: string }} [opts] `of`: the worktree the command works on when it is not
 *   run there; a worktree can have config of its own
 */
export const gitWithoutHooks = (cwd, args, { of = cwd, ...opts } = {}) => gitRaw(cwd, args, { ...opts, env: withGitConfig(hooksOff(of)) });

/** The same for a branch nobody has reviewed: none of `programsOff` runs either. */
export const gitWithoutPrograms = (cwd, args, { of = cwd, ...opts } = {}) => gitRaw(cwd, args, { ...opts, env: withGitConfig(programsOff(of)) });
