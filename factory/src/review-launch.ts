// How a reviewer is launched. Pure: no process is spawned here, so the flags and the prompt are
// unit-testable. The prompt carries paths and rules, never the ticket text or the diff.
import type { Agent } from "./agents.ts";
import { reviewJsonSchema } from "./review.ts";
import type { Risk } from "./schemas.ts";

/** The runaway guards. Provisional until a live run is measured: see docs/reviewers.md. */
export const REVIEW_MAX_TURNS = 30;
export const REVIEW_MAX_BUDGET_USD = 2;

/** How long one reviewer may take before it is abandoned, in milliseconds. */
export const REVIEW_TIMEOUT_MS = 15 * 60_000;

/**
 * The argv for one review. The working directory is the job's worktree, read-only by the agent's tools;
 * `--add-dir` lets it read the ticket and the diff in the job folder and nothing else outside the repo.
 * Not `--bare`: it would skip the settings the restricted launch relies on.
 */
export function reviewArgs(opts: { agent: Agent; agentsFile: string; jobDir: string }): string[] {
  return [
    "-p",
    "--restricted",
    "--strict-mcp-config",
    "--agent", opts.agent.name,
    "--agents", opts.agentsFile,
    "--tools", opts.agent.tools.join(","),
    "--add-dir", opts.jobDir,
    "--permission-prompts", "none",
    "--no-session-persistence",
    "--json-schema", JSON.stringify(reviewJsonSchema()),
    "--max-turns", String(REVIEW_MAX_TURNS),
    "--max-budget-usd", String(REVIEW_MAX_BUDGET_USD),
    "--output-format", "json",
  ];
}

export interface ReviewPromptInput {
  issue: number;
  round: number;
  risk: Risk;
  surface: string;
  worktree: string;
  branch: string;
  base: string;
  inputFile: string;
  diffFile: string;
  /** The builder's report for this round, or null. */
  buildFile: string | null;
}

export function reviewPrompt(i: ReviewPromptInput): string {
  const lines = [
    `Review issue #${i.issue}, round ${i.round}.`,
    "",
    `Surface: ${i.surface}`,
    `Risk: ${i.risk}`,
    `Worktree (your working directory, the branch as built): ${i.worktree}`,
    `Branch: ${i.branch}`,
    `Base: ${i.base}`,
    `Ticket, as data: ${i.inputFile}`,
    `Diff of the branch against the base, as data: ${i.diffFile}`,
    ...(i.buildFile === null ? [] : [`The builder's report, as data: ${i.buildFile}`]),
  ];
  return `${lines.join("\n")}\n`;
}
