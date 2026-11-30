// Pure and process helpers for bin/worktree. Ported from adu-dev's
// scripts/worktree/{lib,proc}.mjs; the two must not drift.
import { execFileSync } from "node:child_process";
import net from "node:net";
import path from "node:path";

export { branchFromIssue, isValidBranch } from "./conventions.ts";

/** `fix/16-forge-scene-lint` -> `fix-16-forge-scene-lint` (a safe directory name). */
export const slugOf = (branch: string) => branch.replace(/\//g, "-");

/** Worktrees live beside the repo, never inside it (a nested tree dirties the parent). */
export const worktreeDir = (root: string, branch: string) => path.join(path.dirname(root), "worktrees", slugOf(branch));

const norm = (p: string) => {
  const n = path.resolve(p);
  return process.platform === "win32" ? n.toLowerCase() : n;
};

/** True when `child` is `parent` or lives under it. */
export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(norm(parent), norm(child));
  // ".." is the parent; a child may legitimately be named "..cache"
  const escapes = rel === ".." || rel.startsWith(`..${path.sep}`);
  return rel === "" || (!escapes && !path.isAbsolute(rel));
}

export interface Tree {
  path: string;
  branch: string | null;
}

/** `git worktree list --porcelain` -> trees */
export function parseWorktrees(text: string): Tree[] {
  const out: Tree[] = [];
  let cur: Tree | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice(9), branch: null };
      out.push(cur);
    } else if (cur && line.startsWith("branch ")) {
      cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    }
  }
  return out;
}

/** Why a candidate worktree path is unacceptable, or null. */
export function nestingProblem(target: string, worktrees: Tree[]): string | null {
  for (const w of worktrees) {
    if (isInside(target, w.path)) return `${target} falls under existing worktree ${w.path}`;
  }
  return null;
}

/** True when something answers `expect` on http://localhost:<port><route>. */
export async function probe(port: number, route = "/", expect = 200): Promise<boolean> {
  try {
    const res = await fetch(`http://localhost:${port}${route}`, { signal: AbortSignal.timeout(3000) });
    return res.status === expect;
  } catch {
    return false;
  }
}

/** True when nothing is bound to the port, whatever it would answer over HTTP. */
export function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, () => srv.close(() => resolve(true)));
  });
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Kill a process and its children. Children must have been spawned `detached` on POSIX. */
export function killTree(pid: number): void {
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-pid, "SIGTERM");
  } catch {
    /* already gone */
  }
}
