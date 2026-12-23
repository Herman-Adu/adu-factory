// Which gates cleared which commit: the evidence behind the `implement` tick. A gate counts only
// while its sha is HEAD, so any later commit invalidates it with nothing to clean up.
//
// The record lives in the worktree's own git dir: never in the tree, so it cannot be committed or
// dirty it, and `git worktree remove` takes it away. The verify half is written by the runner that
// ran the steps. The review half is the agent's word: /code-review leaves nothing a script can check.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const FILE = "chain-gates.json";

const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }).trim();
const recordPath = (cwd) => path.resolve(cwd, git(cwd, ["rev-parse", "--git-path", FILE]));

/** What the worktree at `cwd` has checked out. A gate covers `head` only when `clean`. */
export const snapshot = (cwd) => ({ head: git(cwd, ["rev-parse", "HEAD"]), clean: git(cwd, ["status", "--porcelain"]) === "" });

/** The record as written; anything unreadable is an empty one, so nothing ticks on it. */
function read(cwd) {
  try {
    const record = JSON.parse(fs.readFileSync(recordPath(cwd), "utf8"));
    return { verify: record.verify, review: record.review };
  } catch {
    return {};
  }
}

/**
 * Record that `gate` passed for `sha`.
 * @param {string} cwd
 * @param {"verify"|"review"} gate
 * @param {string} sha
 */
export function recordGate(cwd, gate, sha) {
  fs.writeFileSync(recordPath(cwd), `${JSON.stringify({ ...read(cwd), [gate]: { sha, at: new Date().toISOString() } }, null, 2)}\n`);
}

/** Which gates are on record for `head`. */
export function recordedGates(cwd, head) {
  const { verify, review } = read(cwd);
  return { verify: verify?.sha === head, review: review?.sha === head };
}
