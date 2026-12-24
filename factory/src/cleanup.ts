// What a finished job leaves behind, and its removal: the worktree, the local branch and the remote branch.
// Runs after `merged` or `rejected` is already written, so a failure here is a problem for a person to finish,
// never a change to the job's stage. Beats v2, which removes forcibly: a worktree with uncommitted or untracked
// files is kept, with its branch, and named, so no uncommitted work is lost. Committed work is not checked: like v2,
// the local branch is deleted whatever it holds, because its work is on the PR or was rejected.
// `factory/jobs/<id>/` is never touched.
// The git calls are injected, so the rules are testable with no repository.
import { attempt } from "./attempt.ts";

export interface CleanupDeps {
  /** The job's branch, found by its issue number: the one a worktree has, else a local one, else null. */
  findBranch: (issue: number) => string | null;
  /** Stops the branch's dev servers and app environment and removes its worktree, if it has one. Throws when the worktree is kept, saying why. */
  removeWorktree: (branch: string) => void;
  /** Deletes the local branch whatever it holds: its work is on the PR or was rejected. */
  deleteLocalBranch: (branch: string) => void;
  /** Deletes the remote branch. A branch the remote no longer has is not an error. */
  deleteRemoteBranch: (branch: string) => void;
}

/** Returns the problems; an empty list means nothing is left behind. Never throws. */
export function cleanupJob(issue: number, deps: CleanupDeps): string[] {
  const problems: string[] = [];
  let found: string | null = null;
  attempt(problems, `could not look for #${issue}'s worktree and branch`, () => { found = deps.findBranch(issue); });
  const branch: string | null = found;
  if (branch === null) return problems;
  if (!attempt(problems, `the worktree and branch ${branch} are kept`, () => deps.removeWorktree(branch))) return problems;
  attempt(problems, `could not delete local branch ${branch}`, () => deps.deleteLocalBranch(branch));
  attempt(problems, `could not delete remote branch ${branch}`, () => deps.deleteRemoteBranch(branch));
  return problems;
}
