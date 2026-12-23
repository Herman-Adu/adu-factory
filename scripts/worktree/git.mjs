// The one way the record and the re-install check run git in a given directory.

import { execFileSync } from "node:child_process";

/** git's stdout exactly as printed (file contents must not be trimmed); throws on a non-zero exit. */
export const gitRaw = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });

/** The same, trimmed: for a sha, a path or a status. */
export const git = (cwd, args) => gitRaw(cwd, args).trim();
