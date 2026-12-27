// The one way the files of this directory run git in a given directory.

import { execFileSync } from "node:child_process";
import path from "node:path";

/** git's stdout exactly as printed (file contents must not be trimmed); throws on a non-zero exit. */
export const gitRaw = (cwd, args, opts = {}) => execFileSync("git", args, { cwd, input: "", encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 120_000, maxBuffer: 64 * 1024 * 1024, ...opts });

/** The same, trimmed: for a sha, a path or a status. */
export const git = (cwd, args) => gitRaw(cwd, args).trim();

/**
 * Where `name` lies in the git dir of the worktree at `cwd`: never in the tree, so it cannot be committed. It goes when the
 * worktree does, but for the names git shares between worktrees, such as those under `info/`, `hooks/` and `logs/`.
 */
export const gitPath = (cwd, name) => path.resolve(cwd, git(process.cwd(), ["-C", cwd, "rev-parse", "--git-path", name]));

/**
 * `gitRaw` for a command that may set off no hook, nor fsmonitor, which is one too. `hooksPath` covers the hooks directory.
 * Since 2.54 git also takes hooks from its config, and each is switched off by its own name: one switch for a whole event
 * works in 2.56 and not in 2.54. By `--config-env`, because `-c` would split a name at an equals sign in it.
 * @param {string} cwd
 * @param {string[]} args
 * @param {{ input?: string, timeout?: number, hooksOf?: string }} [opts] `hooksOf`: the worktree the command works on when
 *   it is not run there; a worktree can have config of its own
 */
export function gitWithoutHooks(cwd, args, { hooksOf = cwd, ...opts } = {}) {
  let keys = "";
  try {
    keys = gitRaw(hooksOf, ["config", "-z", "--name-only", "--get-regexp", "^hook\\..*\\.event$"]);
  } catch (e) {
    if (e.status !== 1) throw e; // 1: the config names none
  }
  const named = [...new Set(keys.split("\0").filter(Boolean))].map((key) => `--config-env=${key.replace(/event$/, "enabled")}=WORKTREE_HOOK_ENABLED`);
  return gitRaw(cwd, ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...named, ...args], { ...opts, env: { ...process.env, WORKTREE_HOOK_ENABLED: "false" } });
}
