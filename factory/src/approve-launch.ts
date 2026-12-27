// How the approver is launched. Pure: no process is spawned here, so the flags and the prompt are
// unit-testable. The prompt carries paths and rules, never the ticket text or the reports.
import type { Agent } from "./agents.ts";
import { approveJsonSchema } from "./approve.ts";
import type { Risk } from "./schemas.ts";

/** The runaway guards. Provisional until a live run is measured: see docs/approver.md. */
export const APPROVE_MAX_TURNS = 20;
export const APPROVE_MAX_BUDGET_USD = 1;

/** How long the approver may take before it is abandoned, in milliseconds. */
export const APPROVE_TIMEOUT_MS = 10 * 60_000;

/**
 * The argv for one approval. The working directory is the job's worktree, read-only by the agent's tools;
 * `--add-dir` lets it read the reports in the job folder and nothing else outside the repo.
 */
export function approveArgs(opts: { agent: Agent; agentsFile: string; jobDir: string }): string[] {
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
    "--json-schema", JSON.stringify(approveJsonSchema()),
    "--max-turns", String(APPROVE_MAX_TURNS),
    "--max-budget-usd", String(APPROVE_MAX_BUDGET_USD),
    "--output-format", "json",
  ];
}

export interface ApprovePromptInput {
  issue: number;
  round: number;
  risk: Risk;
  surfaces: string[];
  worktree: string;
  branch: string;
  base: string;
  inputFile: string;
  gateFile: string;
  /** The diff the reviewers read this round: the approver has no git, so this is how it sees what changed. */
  diffFile: string;
  buildFile: string | null;
  reviewFiles: string[];
  /** What people said when sending the job back, oldest first: it is how one of them accepts an escalated change. */
  feedback: string[];
}

export function approvePrompt(i: ApprovePromptInput): string {
  const lines = [
    `Decide issue #${i.issue}, round ${i.round}.`,
    "",
    `Surfaces: ${i.surfaces.join(", ")}`,
    `Risk: ${i.risk}`,
    `Worktree (your working directory, the branch as built): ${i.worktree}`,
    `Branch: ${i.branch}`,
    `Base: ${i.base}`,
    `Ticket, as data: ${i.inputFile}`,
    `Gate result, as data: ${i.gateFile}`,
    `Diff of the branch against the base, as data: ${i.diffFile}`,
    ...(i.buildFile === null ? [] : [`The builder's report, as data: ${i.buildFile}`]),
    ...i.reviewFiles.map((f) => `Review, as data: ${f}`),
    ...i.feedback.map((f) => `What a person said when sending the job back, as data: ${f}`),
  ];
  return `${lines.join("\n")}\n`;
}
