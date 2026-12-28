// Pure helpers for scripts/worktree.mjs. No I/O, so they are unit-testable.

import path from "node:path";

export const TYPES = [
  "feat", "fix", "docs", "chore", "refactor", "perf", "test", "build", "ci", "style", "revert",
];

const types = TYPES.join("|");

/** The branch rule the stations assume. The template's own conventions check (factory/src/conventions.ts) must agree; factory/test/chain.test.ts keeps them equal. */
export const BRANCH = new RegExp("^(" + types + ")/[0-9]+-[a-z0-9]+(-[a-z0-9]+)*$");

export const isValidBranch = (name) => BRANCH.test(name);

/** `fix/16-forge-scene-lint` -> `fix-16-forge-scene-lint` (a safe directory name). */
export const slugOf = (branch) => branch.replace(/\//g, "-");

/** The first line of what went wrong: a child process's stderr when it has one, else the message. */
export const failure = (e) => String(e?.stderr || e?.message || e).trim().split("\n")[0];

/** Worktrees live beside the repo, never inside it (a nested tree dirties the parent). */
export const worktreeDir = (root, branch) =>
  path.join(path.dirname(root), "worktrees", slugOf(branch));

const norm = (p) => {
  const n = path.resolve(p);
  return process.platform === "win32" ? n.toLowerCase() : n;
};

/** True when `child` is `parent` or lives under it. */
export function isInside(child, parent) {
  const rel = path.relative(norm(parent), norm(child));
  // ".." is the parent; a child may legitimately be named "..cache"
  const escapes = rel === ".." || rel.startsWith(".." + path.sep);
  return rel === "" || (!escapes && !path.isAbsolute(rel));
}

/** `git worktree list --porcelain` -> [{ path, branch|null }] */
export function parseWorktrees(text) {
  const out = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice(9), branch: null, locked: null };
      out.push(cur);
    } else if (cur && line.startsWith("branch ")) {
      cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    } else if (cur && /^locked( |$)/.test(line)) {
      cur.locked = line.slice(7);
    }
  }
  return out;
}

/** Why a candidate worktree path is unacceptable, or null. */
export function nestingProblem(target, worktrees) {
  for (const w of worktrees) {
    if (isInside(target, w.path)) return `${target} falls under existing worktree ${w.path}`;
  }
  return null;
}

/** Issue -> `<type>/<n>-<slug>`. bug -> fix; docs -> docs; chore -> chore; else feat. */
export function branchFromIssue({ number, title, labels = [] }) {
  const names = labels.map((l) => (typeof l === "string" ? l : l.name));
  const type = names.includes("bug")
    ? "fix"
    : names.includes("documentation")
      ? "docs"
      : /^(feat|fix|docs|chore|refactor|perf|test|build|ci|style|revert)(\(|:)/.test(title)
        ? title.match(/^[a-z]+/)[0]
        : "feat";
  const subject = title.replace(/^[a-z]+(\([^)]*\))?!?:\s*/, "");
  const slug = subject
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/[\s-]+/)
    .filter(Boolean)
    .slice(0, 5)
    .join("-");
  return `${type}/${number}-${slug || "work"}`;
}

/** On a ticket whose result is a decision or an answer, not a change to the repo: no worktree, no PR, its own rungs. */
export const NO_DIFF_LABEL = "no-diff";

/** Whether an issue, as the REST API gives it, carries that label. */
export const isNoDiff = (issue) => (issue.labels ?? []).some((l) => l.name === NO_DIFF_LABEL);

/** Who an issue is assigned to. */
export const logins = (issue) => (issue.assignees ?? []).map((a) => a.login);

/** Matches the branch of an issue, whatever its type. */
export const issueBranch = (issue) => new RegExp(`^[a-z]+/${issue}-`);

/** The branch's PR that is the work: open, else merged. A closed, unmerged one is not. */
export const branchPr = (prs) => prs.find((p) => p.state === "open") ?? prs.find((p) => p.merged_at);

/**
 * For an issue with no worktree left: the merged PR that finished it, or undefined. An open PR
 * means it is not finished; a fork's branch with a matching name is someone else's.
 */
export function finishedPr(prs, issue) {
  const ofIssue = issueBranch(issue);
  const mine = prs.filter((p) => ofIssue.test(p.head?.ref ?? "") && p.head.repo?.full_name === p.base?.repo?.full_name);
  if (mine.some((p) => p.state === "open")) return undefined;
  return mine.filter((p) => p.merged_at).sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at))[0];
}
