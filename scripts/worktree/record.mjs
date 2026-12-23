// Which gates cleared which commit: the evidence behind the `implement` tick. Each holds one
// sha, so a later commit invalidates it with nothing to clean up; the caller says which commits
// count (HEAD, and with a PR open those under a clean merge of the base).
//
// The record lives in the worktree's own git dir: never in the tree, so it cannot be committed or
// dirty it, and `git worktree remove` takes it away. The verify half is written by the runner that
// ran the steps. The review half is the agent's word: /code-review leaves nothing a script can check.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { makeCleanMerge } from "./range.mjs";

const FILE = "chain-gates.json";

const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }).trim();
const recordPath = (cwd) => path.resolve(cwd, git(cwd, ["rev-parse", "--git-path", FILE]));

/** What the worktree at `cwd` has checked out. A gate covers `head` only when `clean`. */
export const snapshot = (cwd) => ({ head: git(cwd, ["rev-parse", "HEAD"]), clean: git(cwd, ["status", "--porcelain", "--untracked-files=normal"]) === "" });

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

/**
 * The commits whose record still speaks for `head`: itself, then each one under a clean merge of the
 * base, down to the last that holds the branch's own work. `finish` makes such a merge when the branch is behind.
 * @param {string} cwd
 * @param {string} head
 * @param {string} baseRef  e.g. origin/main
 * @returns {string[]}
 */
export function throughBaseMerges(cwd, head, baseRef) {
  const run = (args) => git(cwd, args);
  const isCleanMerge = makeCleanMerge({ run, fetchHead: () => {} });
  const onBase = (sha) => run(["merge-base", sha, baseRef]) === sha;
  const commits = [head];
  for (;;) {
    const [commit, ...parents] = run(["rev-list", "--parents", "-n", "1", commits.at(-1)]).split(" ");
    if (parents.length !== 2 || !onBase(parents[1]) || !isCleanMerge(commit, parents)) return commits;
    commits.push(parents[0]);
  }
}

/** Which gates are on record for any of `commits`. */
export function recordedGates(cwd, commits) {
  const { verify, review } = read(cwd);
  return { verify: commits.includes(verify?.sha), review: commits.includes(review?.sha) };
}
