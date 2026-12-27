// Which gates cleared which commit: the evidence behind the `implement` tick and, in local review mode, the merge. Each holds one
// sha, so a later commit invalidates it with nothing to clean up; the caller says which commits
// count (HEAD, and with a PR open those under a clean merge of the base).
//
// The record lives in the worktree's own git dir: never in the tree, so it cannot be committed or
// dirty it, and `git worktree remove` takes it away. The verify half is written by the runner that
// ran the steps. The review half is the agent's word: /code-review leaves nothing a script can check.

import fs from "node:fs";
import path from "node:path";

import { git } from "./git.mjs";
import { isAncestor, makeBaseMerge, makeCleanMerge } from "./range.mjs";

const FILE = "chain-gates.json";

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

const write = (cwd, record) => fs.writeFileSync(recordPath(cwd), `${JSON.stringify(record, null, 2)}\n`);

/** Forget `gate`: before it runs again, so a run that fails cannot leave an earlier pass standing. */
export const dropGate = (cwd, gate) => write(cwd, { ...read(cwd), [gate]: undefined });

/**
 * Record that `gate` passed for `sha`.
 * @param {string} cwd
 * @param {"verify"|"review"} gate
 * @param {string} sha
 * @param {"reinstall"} [exemption]  why no review had to run; absent when one did.
 */
export const recordGate = (cwd, gate, sha, exemption) => write(cwd, { ...read(cwd), [gate]: { sha, at: new Date().toISOString(), exemption } });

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
  const isBaseMerge = makeBaseMerge({ onBase: (sha) => isAncestor(run, sha, baseRef), isCleanMerge: makeCleanMerge({ run, fetchHead: () => {} }) });
  const commits = [head];
  for (;;) {
    const [commit, ...parents] = run(["rev-list", "--parents", "-n", "1", commits.at(-1)]).split(" ");
    if (!isBaseMerge(commit, parents)) return commits;
    commits.push(parents[0]);
  }
}

/** Whether the worktree's HEAD holds the PR head; one never fetched is not there, so that is a no too. */
export function holdsCommit(cwd, sha) {
  try {
    return isAncestor((args) => git(cwd, args), sha, "HEAD");
  } catch {
    return false;
  }
}

/** Which gates are on record for any of `commits`; `reinstall` when the review half is that exemption. */
export function recordedGates(cwd, commits) {
  const { verify, review } = read(cwd);
  const reviewed = commits.includes(review?.sha);
  return { verify: commits.includes(verify?.sha), review: reviewed, reinstall: reviewed && review.exemption === "reinstall" };
}

/**
 * The commit whose recorded review covers `sha`: itself, or one it only merges the base into; null when there is none.
 * `sha` must have been fetched, and `baseRef` be no older than the merge.
 */
export const reviewedCommit = (cwd, sha, baseRef) => throughBaseMerges(cwd, sha, baseRef).find((commit) => recordedGates(cwd, [commit]).review) ?? null;
