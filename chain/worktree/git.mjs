// The one way the files of this directory run git in a given directory.

import { execFileSync } from "node:child_process";

/** git's stdout exactly as printed (file contents must not be trimmed); throws on a non-zero exit. `input` goes to its stdin. */
export const gitRaw = (cwd, args, input = "") => execFileSync("git", args, { cwd, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 120_000 });

/** The same, trimmed: for a sha, a path or a status. */
export const git = (cwd, args) => gitRaw(cwd, args).trim();

/** Goes before a git command that may run no program of the repo's: no hook, and no fsmonitor, which is one too. */
export const NO_HOOKS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
