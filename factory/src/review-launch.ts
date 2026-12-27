// How a reviewer is launched. Pure: no process is spawned here, so the flags and the prompt are
// unit-testable. The prompt carries paths and rules, never the ticket text or the diff.
import type { Agent } from "./agents.ts";
import { PAGE_TOOLS, appLines, type App } from "./page.ts";
import { reviewJsonSchema } from "./review.ts";
import type { Risk } from "./schemas.ts";

/** The runaway guards. Provisional until a live run is measured: see docs/reviewers.md. */
export const REVIEW_MAX_TURNS = 30;
/** For a reviewer with a page to look at, which spends turns on the browser: twice the largest of the first live runs. */
export const PAGE_REVIEW_MAX_TURNS = 40;
export const REVIEW_MAX_BUDGET_USD = 2;

/** How long one reviewer may take before it is abandoned, in milliseconds. */
export const REVIEW_TIMEOUT_MS = 15 * 60_000;

/**
 * The argv for one review. The working directory is the job's worktree, read-only by the agent's tools;
 * `--add-dir` lets it read the ticket and the diff in the job folder and nothing else outside the repo.
 * `earlierCount` is how many of its own findings the reviewer must settle: the schema asks for that many answers.
 * `browserFile` is the MCP config of the browser, for a reviewer that has a running page to look at, or null. `--tools` names
 * built-in tools only, so the browser's are allowed by name: nobody is there to answer a prompt.
 * Not `--bare`: it would skip the settings the restricted launch relies on.
 */
export function reviewArgs(opts: { agent: Agent; agentsFile: string; jobDir: string; earlierCount: number; browserFile: string | null }): string[] {
  const looks = opts.browserFile !== null;
  return [
    "-p",
    "--restricted",
    "--strict-mcp-config",
    "--agent", opts.agent.name,
    "--agents", opts.agentsFile,
    "--tools", opts.agent.tools.filter((t) => !PAGE_TOOLS.includes(t)).join(","),
    ...(opts.browserFile === null ? [] : ["--mcp-config", opts.browserFile, "--allowedTools", opts.agent.tools.filter((t) => PAGE_TOOLS.includes(t)).join(",")]),
    "--add-dir", opts.jobDir,
    "--permission-prompts", "none",
    "--no-session-persistence",
    "--json-schema", JSON.stringify(reviewJsonSchema(opts.earlierCount, looks)),
    "--max-turns", String(looks ? PAGE_REVIEW_MAX_TURNS : REVIEW_MAX_TURNS),
    "--max-budget-usd", String(REVIEW_MAX_BUDGET_USD),
    "--output-format", "json",
  ];
}

export interface ReviewPromptInput {
  issue: number;
  round: number;
  risk: Risk;
  surfaces: string[];
  worktree: string;
  branch: string;
  base: string;
  inputFile: string;
  diffFile: string;
  /** The builder's report for this round, or null. */
  buildFile: string | null;
  /** This reviewer's own review from the last round it spoke in, or null. */
  previousReview: string | null;
  /** This reviewer's own findings that are not settled yet, as a numbered list, or null when there are none. */
  earlier: { file: string; count: number } | null;
  /** What people said when sending the job back, oldest first. */
  feedback: string[];
  /** The branch's app and where this reviewer's screenshots go, or null for a reviewer that does not look at pages. */
  page: { app: App; screenshots: string } | null;
}

export function reviewPrompt(i: ReviewPromptInput): string {
  const lines = [
    `Review issue #${i.issue}, round ${i.round}.`,
    "",
    `Surfaces: ${i.surfaces.join(", ")}`,
    `Risk: ${i.risk}`,
    `Worktree (your working directory, the branch as built): ${i.worktree}`,
    `Branch: ${i.branch}`,
    `Base: ${i.base}`,
    `Ticket, as data: ${i.inputFile}`,
    `Diff of the branch against the base, as data: ${i.diffFile}`,
    ...(i.buildFile === null ? [] : [`The builder's report, as data: ${i.buildFile}`]),
    ...(i.previousReview === null ? [] : [`Your own earlier review, as data: ${i.previousReview}`]),
    ...(i.earlier === null ? [] : [`Your ${i.earlier.count} earlier finding(s) to check and answer by number, as data: ${i.earlier.file}`]),
    ...i.feedback.map((f) => `What a person said when sending the job back, as data: ${f}`),
    ...(i.page === null ? [] : ["", ...appLines(i.page.app, i.page.screenshots)]),
  ];
  return `${lines.join("\n")}\n`;
}
