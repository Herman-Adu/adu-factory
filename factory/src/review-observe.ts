// What git says the branch changed. The only place the review run touches git; the rest takes it as text.
import { execFileSync } from "node:child_process";

import { changedSince } from "./gate.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });

/** What a branch changed: the diff the agents read, and every path it touches (a moved file's old path too). */
export interface BranchDiff { patch: string; files: string[] }

/** The branch against where it left the base: the remote base when there is one, else the local one. */
export function branchDiff(worktree: string, base: string): BranchDiff {
  let ref = base;
  try {
    git(worktree, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}`);
    ref = `origin/${base}`;
  } catch {
    /* no remote-tracking ref: the local base is all there is */
  }
  return { patch: git(worktree, "diff", `${ref}...HEAD`), files: changedSince(worktree, ref) };
}
