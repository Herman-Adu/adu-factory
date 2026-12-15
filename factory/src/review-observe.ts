// What git says the branch changed. The only place the review run touches git; the rest takes it as text.
import { execFileSync } from "node:child_process";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });

/** The branch against where it left the base: the remote base when there is one, else the local one. */
export function branchDiff(worktree: string, base: string): string {
  let ref = base;
  try {
    git(worktree, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}`);
    ref = `origin/${base}`;
  } catch {
    /* no remote-tracking ref: the local base is all there is */
  }
  return git(worktree, "diff", `${ref}...HEAD`);
}
