// The one way the files of this directory run git in a given directory.

import { execFileSync } from "node:child_process";

/** git's stdout exactly as printed (file contents must not be trimmed); throws on a non-zero exit. `input` goes to its stdin. */
export const gitRaw = (cwd, args, input = "") => execFileSync("git", args, { cwd, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });

/** The same, trimmed: for a sha, a path or a status. */
export const git = (cwd, args) => gitRaw(cwd, args).trim();

/** Goes before a git command that writes files or the index and may set off no hook, nor fsmonitor, which is one too.
 *  `hooksPath` covers the hooks directory; a newer git also takes hooks from the config, which only `enabled` turns off. */
export const NO_HOOKS = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "hook.post-checkout.enabled=false", "hook.post-index-change.enabled=false"].flatMap((o) => ["-c", o]);
