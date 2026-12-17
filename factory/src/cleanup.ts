// What a finished job leaves behind, and its removal: the worktree, the local branch and the remote branch.
// Runs after `merged` or `rejected` is already written, so a failure here is a problem for a person to finish,
// never a change to the job's stage. Beats v2, which removes forcibly: a worktree with uncommitted or untracked
// files is kept, with its branch, and named, so no uncommitted work is lost. Committed work is not checked: like v2,
// the local branch is deleted whatever it holds, because its work is on the PR or was rejected.
// `factory/jobs/<id>/` is never touched.
// The git calls are injected, so the rules are testable with no repository.

export interface JobTree {
  path: string;
  branch: string;
}

export interface CleanupDeps {
  /** The job's worktree, found by its issue number, or null when it has none. Never creates one. */
  findWorktree: (issue: number) => JobTree | null;
  /** The job's local branch when it has no worktree (found by issue number), or null. */
  findBranch: (issue: number) => string | null;
  /** True when the tree holds uncommitted or untracked files. */
  isDirty: (worktree: string) => boolean;
  /** Removes the worktree (not forced). */
  removeWorktree: (worktree: string) => void;
  /** Deletes the local branch whatever it holds: its work is on the PR or was rejected. */
  deleteLocalBranch: (branch: string) => void;
  /** Deletes the remote branch. A branch the remote no longer has is not an error. */
  deleteRemoteBranch: (branch: string) => void;
}

/** Returns the problems; an empty list means nothing is left behind. Never throws. */
export function cleanupJob(issue: number, deps: CleanupDeps): string[] {
  const problems: string[] = [];
  const attempt = (what: string, f: () => void): boolean => {
    try { f(); return true; } catch (e) { problems.push(`${what}: ${e instanceof Error ? e.message : String(e)}`); return false; }
  };

  let tree: JobTree | null = null;
  let branch: string | null = null;
  if (!attempt(`could not look for #${issue}'s worktree`, () => { tree = deps.findWorktree(issue); })) return problems;
  if (tree !== null) {
    const t: JobTree = tree;
    branch = t.branch;
    let dirty = false;
    if (!attempt(`could not tell whether ${t.path} is clean`, () => { dirty = deps.isDirty(t.path); })) return problems;
    if (dirty) {
      problems.push(`${t.path} has uncommitted or untracked files, so the worktree and branch ${t.branch} are kept`);
      return problems;
    }
    if (!attempt(`could not remove worktree ${t.path}`, () => deps.removeWorktree(t.path))) return problems;
  } else {
    attempt(`could not look for #${issue}'s branch`, () => { branch = deps.findBranch(issue); });
  }

  const b: string | null = branch;
  if (b === null) return problems;
  attempt(`could not delete local branch ${b}`, () => deps.deleteLocalBranch(b));
  attempt(`could not delete remote branch ${b}`, () => deps.deleteRemoteBranch(b));
  return problems;
}
