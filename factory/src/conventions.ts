// House conventions, one definition: branches are <type>/<issue>-<slug>,
// PR titles are Conventional Commits. Used by bin/worktree and the CI check.

export const TYPES = [
  "feat", "fix", "docs", "chore", "refactor", "perf", "test", "build", "ci", "style", "revert",
] as const;

const types = TYPES.join("|");

export const TITLE = new RegExp(`^(${types})(\\([a-z0-9-]+\\))?!?: \\S.{0,70}$`);
export const BRANCH = new RegExp(`^(${types})/[0-9]+-[a-z0-9]+(-[a-z0-9]+)*$`);
const EXEMPT_BRANCH = /^dependabot\//;

export const isValidBranch = (name: string) => BRANCH.test(name);

/** Issue number from a branch that matches the convention, else null. */
export function issueOfBranch(name: string): number | null {
  const m = /^[a-z]+\/([0-9]+)-/.exec(name);
  return m && BRANCH.test(name) ? Number(m[1]) : null;
}

export function checkConventions(title: string, branch: string): string[] {
  const failures: string[] = [];
  if (!TITLE.test(title)) {
    failures.push(
      `PR title "${title}" is not a Conventional Commit.\n` +
        `  Expected: type(scope): subject, type one of ${TYPES.join(", ")}, at most 72 characters after the type.`,
    );
  }
  if (!EXEMPT_BRANCH.test(branch) && !BRANCH.test(branch)) {
    failures.push(`Branch "${branch}" does not match <type>/<issue>-<slug>.\n  Example: fix/16-forge-scene-lint`);
  }
  return failures;
}

/** Issue -> `<type>/<n>-<slug>`. bug -> fix; documentation -> docs; a conventional title prefix wins over feat. */
export function branchFromIssue(issue: { number: number; title: string; labels?: Array<string | { name: string }> }): string {
  const names = (issue.labels ?? []).map((l) => (typeof l === "string" ? l : l.name));
  const prefix = /^(feat|fix|docs|chore|refactor|perf|test|build|ci|style|revert)(\(|:)/.exec(issue.title);
  const type = names.includes("bug") ? "fix" : names.includes("documentation") ? "docs" : prefix?.[1] ?? "feat";
  const subject = issue.title.replace(/^[a-z]+(\([^)]*\))?!?:\s*/, "");
  const slug = subject
    .normalize("NFKD").toLowerCase().replace(/[^a-z0-9\s-]/g, " ")
    .split(/[\s-]+/).filter(Boolean).slice(0, 5).join("-");
  return `${type}/${issue.number}-${slug || "work"}`;
}
