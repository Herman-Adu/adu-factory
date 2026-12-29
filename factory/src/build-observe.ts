// What git and GitHub say about a builder's branch, and its way to GitHub. The only place the build rules touch the world;
// the rules themselves (build.ts) take the result as plain facts.
import { execFileSync } from "node:child_process";

import { closesIssue, type BuildFacts } from "./build.ts";
import * as gh from "./github.ts";
import { pushBranch } from "./merge-observe.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A missing remote branch or PR is a fact (false, null), not an error. */
export function observeBranch(worktree: string, branch: string, issue: number, repo: string): Omit<BuildFacts, "report"> {
  const head = git(worktree, "rev-parse", "HEAD");
  let remote = "";
  try {
    remote = git(worktree, "ls-remote", "origin", `refs/heads/${branch}`).split(/\s+/)[0] ?? "";
  } catch {
    /* an unreachable remote means not pushed */
  }
  const pr = gh.findOpenPr(repo, branch, worktree);
  return {
    pushed: remote !== "" && remote === head,
    pr: pr === null ? null : { number: pr.number, draft: pr.draft, closes: closesIssue(pr.body, issue) },
    treeClean: git(worktree, "status", "--porcelain") === "",
  };
}

/** Pushes the branch, never forced, and opens its draft PR or brings the title and body of the open one up to date. */
export function publishBranch(worktree: string, branch: string, base: string, repo: string, text: { title: string; body: string }): void {
  pushBranch(worktree, branch, base);
  const pr = gh.findOpenPr(repo, branch, worktree);
  if (pr === null) gh.createDraftPr(repo, { ...text, head: branch, base }, worktree);
  else gh.updatePr(repo, pr.number, text, worktree);
}
