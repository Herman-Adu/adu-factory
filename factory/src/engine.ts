// The chain's worktree engine, run as a command: worktrees are named, made and removed there and nowhere else.
// A command and not an import, because its steps are async and end in an exit code, and job cleanup is neither.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { isMergeAnswer, type MergeAnswer } from "../../scripts/worktree/merge-method.mjs";

/** Install ships it to the same place in every repo; the template has it as a generated copy. */
const ENGINE = path.resolve(import.meta.dirname, "../../scripts/worktree.mjs");

/** Runs one engine command on the repo at `root`. Throws what it printed when it fails. */
export function runEngine(root: string, ...args: string[]): { stdout: string; stderr: string } {
  const p = spawnSync(process.execPath, [ENGINE, ...args], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }); // a repo's own setup and stop commands print into it
  if (p.error) throw p.error;
  if (p.status !== 0) throw new Error((p.stderr || p.stdout).trim() || `worktree ${args[0]} failed (exit ${p.status})`);
  return { stdout: p.stdout.trim(), stderr: p.stderr.trim() };
}

/**
 * Makes the worktree of `branch`, or sets up the one there is; returns its path. `--recopy`: a builder's edit to a copied
 * file, which git usually ignores, is in no diff, so it must not reach the gate or a reviewer.
 */
export const createWorktree = (root: string, branch: string): string => lastLine(runEngine(root, "create", branch, "--recopy").stdout);

/** The branch name for an issue. */
export const nameBranch = (root: string, issue: number): string => lastLine(runEngine(root, "name", String(issue)).stdout);

/** How the repo's `mergeMethodCommand` says to merge the PR with this head, or null when the repo has none. Throws when it gives no usable answer. */
export function mergeMethodOf(root: string, head: string): MergeAnswer | null {
  const { stdout } = runEngine(root, "merge-method", head);
  if (stdout === "") return null;
  if (!isMergeAnswer(stdout)) throw new Error(`worktree merge-method printed ${JSON.stringify(stdout)}`);
  return stdout;
}

const lastLine = (stdout: string): string => stdout.split(/\r?\n/).at(-1) as string;

/**
 * Runs an engine command that starts something; returns its exit code and what it said. Exit 3 is an address or port another one has. Its messages go to the end of
 * `log`, a file and not a pipe: what it started may keep them open, and a pipe would then never end.
 */
export function startWithEngine(root: string, log: string, ...args: string[]): { code: number | null; said: string } {
  const from = fs.existsSync(log) ? fs.statSync(log).size : 0;
  const out = fs.openSync(log, "a");
  try {
    const p = spawnSync(process.execPath, [ENGINE, ...args], { cwd: root, stdio: ["ignore", "ignore", out] });
    if (p.error) throw p.error;
    const said = fs.readFileSync(log).subarray(from).toString("utf8").trim();
    return { code: p.status, said: said || `worktree ${args[0]} failed (exit ${p.status})` };
  } finally {
    fs.closeSync(out);
  }
}
