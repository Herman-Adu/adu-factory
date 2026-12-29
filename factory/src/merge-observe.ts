// The git half of `job merge`: bring the branch up to date with the base, and push it. The only place the
// merge touches git; the rules (merge.ts) take it as injected functions. Nothing is forced, and only the
// job's own branch is ever pushed.
import { gitWithoutHooks } from "../../scripts/worktree/git.mjs";
import type { SyncResult } from "./merge.ts";

/** With no hook: a repo can keep its hooks in the tree, and then a merge or a push here would run the branch's own code. */
const git = (cwd: string, ...args: string[]): string => gitWithoutHooks(cwd, args, { timeout: 10 * 60_000 }).trim();

const stderrOf = (e: unknown): string => {
  const err = e as { stderr?: unknown; stdout?: unknown; message?: unknown };
  return String(err.stderr || err.stdout || err.message || e).trim();
};

/**
 * Merges `origin/<base>` into the branch. A conflict aborts the merge, so the tree is left as it was and the
 * person who picks the job up finds a clean worktree. A dirty tree is refused: a merge must not carry stray edits.
 */
export function syncBranch(worktree: string, base: string): SyncResult {
  if (git(worktree, "status", "--porcelain") !== "") return { ok: false, reason: "the worktree has uncommitted changes" };
  git(worktree, "fetch", "origin", base);
  try {
    git(worktree, "merge", "--no-edit", `origin/${base}`);
  } catch (e) {
    const reason = stderrOf(e);
    try { git(worktree, "merge", "--abort"); } catch { /* no merge in progress: nothing to undo */ }
    return { ok: false, reason };
  }
  return { ok: true, head: git(worktree, "rev-parse", "HEAD") };
}

/** Refuses a branch that is, or could be taken for, the base: the factory never pushes to it. */
export function pushRefusal(branch: string, base: string): string | null {
  if (branch === "" || branch === "HEAD") return "the worktree is not on a branch";
  if (branch === base || branch === "main" || branch === "master") return `${branch} is a base branch: the factory never pushes to it`;
  return null;
}

/** A plain push of the job's own branch, spelled out (`HEAD:refs/heads/<branch>`) and never forced. */
export function pushBranch(worktree: string, branch: string, base: string): void {
  const why = pushRefusal(branch, base);
  if (why !== null) throw new Error(why);
  git(worktree, "push", "origin", `HEAD:refs/heads/${branch}`);
}
