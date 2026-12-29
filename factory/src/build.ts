// The deterministic half of the builder: what build.md must say, and what the spine checks
// before a job leaves `build`. Pure: the caller observes git and GitHub and passes the facts,
// so every rule is unit-testable with no model, no repo and no network.

export type BuildStatus = "READY" | "BLOCKED";

/** The job folder file the builder writes. */
export const BUILD_FILE = "build.md";
/** The job folder file it writes the pull request's title and body to: the host opens the PR. */
export const PR_FILE = "pr-body.md";

export type ParsedBuild = { ok: true; status: BuildStatus; summary: string[] } | { ok: false; reason: string };

const SUMMARY_MIN = 3;
const SUMMARY_MAX = 5;

/**
 * The first line must be `STATUS: READY` or `STATUS: BLOCKED`. A READY report must carry a
 * `## Summary` of three to five bullets; a BLOCKED one needs only its status line, because a
 * run that stops must always be able to say so.
 */
export function parseBuildMd(text: string): ParsedBuild {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const first = (lines[0] ?? "").trim();
  const m = /^STATUS: (READY|BLOCKED)$/.exec(first);
  if (!m) return { ok: false, reason: `build.md must start with "STATUS: READY" or "STATUS: BLOCKED" (first line: ${JSON.stringify(first.slice(0, 60))})` };
  const status = m[1] as BuildStatus;

  const at = lines.findIndex((l) => l.trim() === "## Summary");
  const summary: string[] = [];
  if (at >= 0) {
    for (const l of lines.slice(at + 1)) {
      if (/^#{1,6}\s/.test(l)) break;
      const b = /^\s*[-*]\s+(\S.*)$/.exec(l);
      if (b) summary.push((b[1] as string).trim());
    }
  }
  if (status === "READY" && (summary.length < SUMMARY_MIN || summary.length > SUMMARY_MAX)) {
    return { ok: false, reason: `a READY build.md needs a "## Summary" of ${SUMMARY_MIN} to ${SUMMARY_MAX} bullets (found ${summary.length})` };
  }
  return { ok: true, status, summary };
}

/** The first line is `TITLE: <title>`, the rest is the body. A body that does not close the issue gets the line that does. */
export function parsePrText(text: string, issue: number): { ok: true; title: string; body: string } | { ok: false; reason: string } {
  const [first = "", ...rest] = text.replace(/\r\n/g, "\n").split("\n");
  const title = /^TITLE: +(\S.*?) *$/.exec(first)?.[1];
  if (title === undefined || title.length > 200) return { ok: false, reason: `${PR_FILE} must start with "TITLE: " and a title of at most 200 characters (first line: ${JSON.stringify(first.slice(0, 60))})` };
  const body = rest.join("\n").trim();
  return { ok: true, title, body: closesIssue(body, issue) ? body : `Closes #${issue}\n\n${body}`.trim() };
}

/** What the caller saw in the world. The spine never guesses these. */
export interface BuildFacts {
  /** build.md as written for this round, or null when there is none. */
  report: ParsedBuild | null;
  /** The worktree's HEAD is what the remote branch holds. */
  pushed: boolean;
  /** The open PR for the branch, or null. `closes` is whether its body closes this issue. */
  pr: { number: number; draft: boolean; closes: boolean } | null;
  /** `git status --porcelain` printed nothing. Where the builder worked was looked at before the push. */
  treeClean: boolean;
}

/** Why the job may not move from build to gate, or null. Every reason is listed, not only the first. */
export function buildRefusal(f: BuildFacts): string | null {
  const why: string[] = [];
  if (f.report === null) why.push("the builder wrote no build.md");
  else if (!f.report.ok) why.push(f.report.reason);
  else if (f.report.status !== "READY") why.push(`build.md says STATUS: ${f.report.status}`);
  if (!f.pushed) why.push("the branch is not pushed (the remote branch is missing or behind HEAD)");
  if (f.pr === null) why.push("no open PR exists for the branch");
  else {
    if (!f.pr.draft) why.push(`PR #${f.pr.number} is not a draft`);
    if (!f.pr.closes) why.push(`PR #${f.pr.number} does not close the issue`);
  }
  if (!f.treeClean) why.push("the working tree is not clean");
  return why.length === 0 ? null : why.join("; ");
}

/** Whether a PR body closes the issue, by GitHub's own keywords. `#12` must not match `#123`. */
export const closesIssue = (body: string, issue: number): boolean =>
  new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+#${issue}(?![0-9])`, "i").test(body);
