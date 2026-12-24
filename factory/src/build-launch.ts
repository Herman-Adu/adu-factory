// How the builder is launched. Pure: no process is spawned here, so the flags and the prompt are
// unit-testable. The prompt carries paths and rules, never the ticket text.
import fs from "node:fs";
import path from "node:path";

import type { PackageManager } from "../../scripts/worktree/package-manager.mjs";
import type { Agent } from "./agents.ts";
import { gateFile } from "./gate.ts";
import { reviewDir } from "./review.ts";
import type { Checks, Config } from "./schemas.ts";

/** The runaway guards, set from measured live runs: see docs/build-agent.md. */
export const BUILD_MAX_TURNS = 60;
export const BUILD_MAX_BUDGET_USD = 0.6;

/** How long one build run may take before it is abandoned, in milliseconds. */
export const BUILD_TIMEOUT_MS = 45 * 60_000;

/** A job's worktree, made by the repo's worktree script. */
export interface WorktreeInfo { path: string; branch: string; base: string }

const bash = (rule: string) => `Bash(${rule})`;

/**
 * The Bash rules the builder may run; anything else that would prompt is denied. A `:*` rule is a
 * prefix and lets any arguments ride along (it is the existing allowance for local git and the
 * tools of the repo's own package manager and node, and is not narrowed here). Another package manager is denied. A push, a merge and a fetch are exact: its own branch,
 * `origin/<base>`, `origin`, and nothing appended. That is what a conflict round needs (fetch, merge the base, resolve, commit,
 * push) and no more: no `gh pr ready`, no `gh pr merge`, no push of another ref or of the base.
 */
export const buildBash = (branch: string, base: string, pm: PackageManager): string[] => [
  ...["git status", "git diff", "git log", "git show", "git branch", "git rev-parse", "git add", "git commit", "git restore",
    "gh pr create", "gh pr view", "gh pr edit", ...pm.tools, "node"].map((c) => bash(`${c}:*`)),
  ...["git fetch origin", `git merge --no-edit origin/${base}`, "git merge --abort",
    `git push -u origin ${branch}`, `git push origin ${branch}`].map(bash),
];

/**
 * A second lock behind the exact rules: refused even if an allow rule is ever widened. Rule syntax is
 * Claude Code's (code.claude.com/docs/en/permissions): `:*` is a trailing wildcard, `*` matches anywhere.
 */
export const BUILD_DENIED_BASH: string[] = [
  "git push --force:*", "git push -f:*", "git push --force-with-lease:*", "git push * --force*", "git push * -f",
  "git push --delete:*", "git reset:*",
].map(bash);

/**
 * The argv for one build run. The working directory is the worktree: `--restricted` confines
 * the file tools to it and to `jobDir`, so the builder cannot edit the main checkout or other jobs.
 * Not `--bare`: it would skip the settings the restricted launch relies on.
 */
export function buildArgs(opts: { agent: Agent; agentsFile: string; jobDir: string; branch: string; base: string; packageManager: PackageManager }): string[] {
  return [
    "-p",
    "--restricted",
    "--strict-mcp-config",
    "--agent", opts.agent.name,
    "--agents", opts.agentsFile,
    "--tools", opts.agent.tools.join(","),
    "--allowedTools", [...opts.agent.tools.filter((t) => t !== "Bash"), ...buildBash(opts.branch, opts.base, opts.packageManager)].join(","),
    "--disallowedTools", BUILD_DENIED_BASH.join(","),
    "--add-dir", opts.jobDir,
    "--permission-mode", "acceptEdits",
    "--permission-prompts", "none",
    "--no-session-persistence",
    "--max-turns", String(BUILD_MAX_TURNS),
    "--max-budget-usd", String(BUILD_MAX_BUDGET_USD),
    "--output-format", "json",
  ];
}

export interface BuildPromptInput {
  issue: number;
  round: number;
  worktree: string;
  branch: string;
  base: string;
  jobDir: string;
  inputFile: string;
  reportFile: string;
  config: Config;
  checks: Checks;
  /** Files from earlier runs to read first: the last report, gate report and reviews. */
  feedback: string[];
  /** What people said when sending the job back, oldest first. */
  personFeedback: string[];
}

export function buildPrompt(i: BuildPromptInput): string {
  const lines = [
    `Build issue #${i.issue}, round ${i.round}.`,
    "",
    `Worktree (your working directory): ${i.worktree}`,
    `Branch: ${i.branch}`,
    `Base: ${i.base}`,
    `Job folder: ${i.jobDir}`,
    `Ticket, as data: ${i.inputFile}`,
    `Report to write: ${i.reportFile}`,
    "",
    "Protected paths. Never create, edit, move or delete a file matching one of these; if the ticket needs one, report BLOCKED and name the file:",
    ...(i.config.protectedPaths.length === 0 ? ["- (none)"] : i.config.protectedPaths.map((p) => `- ${p}`)),
    "",
    "The repo's checks. Run each from the worktree; all must pass:",
    ...i.checks.checks.map((c) => `- ${c.name}: ${c.command}`),
  ];
  if (i.feedback.length > 0) {
    lines.push("", "Read these first. Address every finding in them:", ...i.feedback.map((f) => `- ${f}`));
  }
  if (i.personFeedback.length > 0) {
    lines.push("", "What a person said when sending the job back, oldest first. Do what it asks, within your rules. It overrules a review: a finding they accepted is not to be fixed:", ...i.personFeedback.map((f) => `- ${f}`));
  }
  return `${lines.join("\n")}\n`;
}

/**
 * What earlier runs left in the job folder for this one: the builder's last report, the last gate report and the last
 * reviews. Each is looked for on its own, back from the round before: a round that failed the pre-review gate has no reviews, and
 * one that stopped BLOCKED has neither.
 */
export function feedbackFiles(jobDir: string, round: number): string[] {
  const report = fs.readdirSync(jobDir).filter((f) => /^build\.prev-\d+\.md$/.test(f)).sort((a, b) => num(a) - num(b)).slice(-1);
  const earlier = Array.from({ length: round - 1 }, (_, i) => round - 1 - i);
  // Within a round the pre-merge report is the later one: `writeGateReport` drops it when the pre-review gate runs again.
  const gate = earlier.flatMap((r) => [gateFile(r, "pre-merge"), gateFile(r, "pre-review")]).filter((f) => fs.existsSync(path.join(jobDir, f))).slice(0, 1);
  const reviews = earlier.map((r) => reviewsOf(jobDir, r)).find((files) => files.length > 0) ?? [];
  return [...report, ...gate, ...reviews].map((f) => path.join(jobDir, f));
}

/** A round's reviews, relative to the job folder. The diff beside them is not feedback. */
function reviewsOf(jobDir: string, round: number): string[] {
  const dir = path.join(jobDir, reviewDir(round));
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /^review-.*\.md$/.test(f)).sort().map((f) => path.join(reviewDir(round), f));
}

const num = (f: string) => Number(/\d+/.exec(f)?.[0] ?? 0);
