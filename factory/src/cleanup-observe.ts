// The git half of job cleanup: find the job's branch by its issue number, and remove it and its worktree.
// The worktree goes through the chain's engine, which stops its dev servers and app environment first and keeps a dirty one.
// The rules (cleanup.ts) take these as injected functions. Nothing here creates a worktree.
import { execFileSync } from "node:child_process";

import { isInside, parseWorktrees } from "../../scripts/worktree/lib.mjs";
import type { CleanupDeps } from "./cleanup.ts";
import { issueOfBranch } from "./conventions.ts";
import { runEngine } from "./engine.ts";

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
    findBranch: (issue) => {
      const checkedOut = trees().flatMap((t) => (t.branch === null ? [] : [t.branch]));
      const local = git(root, "for-each-ref", "--format=%(refname:short)", "refs/heads").split(/\r?\n/);
      return [...checkedOut, ...local].find((b) => isJobBranch(b, issue)) ?? null;
    },
    removeWorktree: (branch) => {
      // The engine runs from `root`, so it cannot see that the person is standing in the tree.
      const tree = trees().find((t) => t.branch === branch);
      if (tree && isInside(process.cwd(), tree.path)) throw new Error(`this was run from inside ${tree.path}; run it again from ${root}`);
      const { stderr } = runEngine(root, "remove", branch);
      if (stderr !== "") console.error(stderr); // what it stopped, and any server it left running because it is not this worktree's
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
