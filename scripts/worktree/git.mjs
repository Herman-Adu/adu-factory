// The one way the files of this directory run git in a given directory.

import { execFileSync } from "node:child_process";

/** git's stdout exactly as printed (file contents must not be trimmed); throws on a non-zero exit. `input` goes to its stdin. */
export const gitRaw = (cwd, args, input = "") => execFileSync("git", args, { cwd, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });

/** The same, trimmed: for a sha, a path or a status. */
export const git = (cwd, args) => gitRaw(cwd, args).trim();

/** What goes before a git command in `cwd` that writes files or the index and may set off no hook, nor fsmonitor, which is
 *  one too. `hooksPath` covers the hooks directory. Since 2.54 git also takes hooks from its config, and each is switched
 *  off by its own name: one switch for a whole event works in 2.56 and not in 2.54. */
export function withoutHooks(cwd) {
  let keys = "";
  try {
    keys = gitRaw(cwd, ["config", "-z", "--name-only", "--get-regexp", "^hook\\..*\\.event$"]);
  } catch (e) {
    if (e.status !== 1) throw e; // 1: the config names none
  }
  const named = [...new Set(keys.split("\0").filter(Boolean))].map((key) => key.replace(/event$/, "enabled=false"));
  return ["core.hooksPath=/dev/null", "core.fsmonitor=false", ...named].flatMap((option) => ["-c", option]);
}
