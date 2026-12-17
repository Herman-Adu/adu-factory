// The git half of job cleanup: find the job's worktree and branch by its issue number, and remove them.
// The rules (cleanup.ts) take these as injected functions. Nothing here creates a worktree.
import { execFileSync } from "node:child_process";
import fs from "node:fs";

import type { CleanupDeps, JobTree } from "./cleanup.ts";
import { issueOfBranch } from "./conventions.ts";
import { parseWorktrees } from "./worktree.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LC_ALL: "C" } }).trim();

const stderrOf = (e: unknown): string => {
  const err = e as { stderr?: unknown; stdout?: unknown; message?: unknown };
  return String(err.stderr || err.stdout || err.message || e).trim();
};

/** The branch a job's worktree is cut on: the repo's own convention, `<type>/<issue>-<slug>`. */
const isJobBranch = (branch: string, issue: number): boolean => issueOfBranch(branch) === issue;

export function gitCleanupDeps(root: string): CleanupDeps {
  const trees = () => parseWorktrees(git(root, "worktree", "list", "--porcelain"));
  return {
    findWorktree: (issue): JobTree | null => {
      const t = trees().find((x) => x.branch !== null && isJobBranch(x.branch, issue));
      return t === undefined ? null : { path: t.path, branch: t.branch as string };
    },
    findBranch: (issue) => {
      const names = git(root, "for-each-ref", "--format=%(refname:short)", "refs/heads").split(/\r?\n/);
      return names.find((n) => isJobBranch(n, issue)) ?? null;
    },
    isDirty: (worktree) => git(worktree, "status", "--porcelain") !== "",
    removeWorktree: (worktree) => {
      try {
        git(root, "worktree", "remove", worktree);
      } catch (e) {
        // On Windows git can unregister the tree and then fail to delete a directory something still holds.
        if (trees().some((t) => t.path === worktree)) throw new Error(stderrOf(e));
        fs.rmSync(worktree, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
      }
      git(root, "worktree", "prune");
      if (fs.existsSync(worktree)) throw new Error(`${worktree} is still on disk`);
    },
    // -D, not -d: a squash merge leaves the branch unmerged as far as git can tell, and a rejected one never merged.
    deleteLocalBranch: (branch) => { git(root, "branch", "-D", branch); },
    deleteRemoteBranch: (branch) => {
      try {
        git(root, "push", "origin", "--delete", branch);
      } catch (e) {
        // GitHub may have deleted it already after the merge: that is the end state wanted.
        if (!/remote ref does not exist/.test(stderrOf(e))) throw new Error(stderrOf(e));
      }
    },
  };
}
