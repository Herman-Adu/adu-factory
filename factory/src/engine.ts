// The chain's worktree engine, run as a command: worktrees are named, made and removed there and nowhere else.
// A command and not an import, because its steps are async and end in an exit code, and job cleanup is neither.
import { spawnSync } from "node:child_process";
import path from "node:path";

/** Install ships it to the same place in every repo; the template has it as a generated copy. */
const ENGINE = path.resolve(import.meta.dirname, "../../scripts/worktree.mjs");

/** Runs one engine command on the repo at `root`. Throws what it printed when it fails. */
export function runEngine(root: string, ...args: string[]): { stdout: string; stderr: string } {
  const p = spawnSync(process.execPath, [ENGINE, ...args], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }); // a repo's own setup and stop commands print into it
  if (p.error) throw p.error;
  if (p.status !== 0) throw new Error((p.stderr || p.stdout).trim() || `worktree ${args[0]} failed (exit ${p.status})`);
  return { stdout: p.stdout.trim(), stderr: p.stderr.trim() };
}
