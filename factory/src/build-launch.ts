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
export const BUILD_MAX_BUDGET_USD = 1.5;

/** How long one build run may take before it is abandoned, in milliseconds. */
export const BUILD_TIMEOUT_MS = 45 * 60_000;

/** A job's worktree, made by the repo's worktree script. */
export interface WorktreeInfo { path: string; branch: string; base: string }

const bash = (rule: string) => `Bash(${rule})`;

/**
 * The Bash rules the builder may run; anything else that would prompt is denied. A `:*` rule is a
 * prefix and lets any arguments ride along. What keeps a script in is the sandbox and not this list: the list keeps the agent
 * to its job. Another package manager is denied. A merge is exact, `origin/<base>` and nothing appended, which is what a conflict
 * round needs. No fetch, no push and no `gh`: the host brought the base, and it pushes and opens the PR.
 */
export const buildBash = (base: string, pm: PackageManager): string[] => [
  ...["git status", "git diff", "git log", "git show", "git branch", "git rev-parse", "git add", "git commit", "git restore", ...pm.tools, "node"].map((c) => bash(`${c}:*`)),
  ...[`git merge --no-edit origin/${base}`, "git merge --abort"].map(bash),
];

/**
 * A second lock behind the exact rules: refused even if an allow rule is ever widened. Rule syntax is
 * Claude Code's (code.claude.com/docs/en/permissions): `:*` is a trailing wildcard. A rewritten history is refused by the host too.
 */
export const BUILD_DENIED_BASH: string[] = ["git push:*", "git reset:*", "git commit --amend:*", "git commit * --amend*"].map(bash);

/**
 * The argv for one build run, in the sandbox. The working directory is the branch's: `--restricted` confines
 * the file tools to it and to `jobDir`, the copies of the job's files in the sandbox.
 * Not `--bare`: it would skip the settings the restricted launch relies on.
 */
export function buildArgs(opts: { agent: Agent; agentsFile: string; jobDir: string; base: string; packageManager: PackageManager }): string[] {
  return [
    "-p",
    "--restricted",
    "--strict-mcp-config",
    "--agent", opts.agent.name,
    "--agents", opts.agentsFile,
    "--tools", opts.agent.tools.join(","),
    "--allowedTools", [...opts.agent.tools.filter((t) => t !== "Bash"), ...buildBash(opts.base, opts.packageManager)].join(","),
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
  /** Where the pull request's title and body go. */
  prFile: string;
  /** What the repo's own setup printed when it failed, or null. */
  setupLog: string | null;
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
    `Pull request text to write: ${i.prFile}`,
    "",
    "Protected paths. Never create, edit, move or delete a file matching one of these; if the ticket needs one, report BLOCKED and name the file:",
    ...(i.config.protectedPaths.length === 0 ? ["- (none)"] : i.config.protectedPaths.map((p) => `- ${p}`)),
    "",
    "The repo's checks. Run each from the worktree; all must pass:",
    ...i.checks.checks.map((c) => `- ${c.name}: ${c.command}`),
  ];
  if (i.setupLog !== null) lines.push("", `The repo's setup failed in this checkout, so its packages may be missing. What it printed: ${i.setupLog}`);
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
