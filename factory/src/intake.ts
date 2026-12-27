// Deterministic intake: the checks that need no LLM. An empty result means
// the ticket may proceed to the intake agent.
import { NO_DIFF_LABEL } from "../../scripts/worktree/lib.mjs";
import type { Config } from "./schemas.ts";

/** One issue comment. `association` and `userType` say whose words these are. */
export interface IssueComment {
  author: string;
  /** GitHub `author_association`: OWNER, MEMBER, CONTRIBUTOR, NONE, ... */
  association: string;
  /** GitHub `user.type`: User, Bot, ... */
  userType: string;
  body: string;
  createdAt: string;
}

export interface IssueFacts {
  number: number;
  state: string;
  isPullRequest: boolean;
  labels: string[];
  body: string;
  /** `parent_issue_url`: the native sub-issue parent, null when there is none. */
  parentIssueUrl: string | null;
  comments: IssueComment[];
}

/** The work chain's triage label (`docs/agents/triage-labels.md`). A ticket carrying it and the queue label could be taken twice. */
export const WORK_CHAIN_LABEL = "ready-for-agent";

/** The refusal for a queued ticket with a label the factory cannot work beside, or null: the work chain's, or `no-diff`, which gets no worktree to build in. */
export function labelClash(labels: string[], config: Config): string | null {
  if (!labels.includes(config.queueLabel)) return null;
  if (labels.includes(NO_DIFF_LABEL)) return `this ticket is labelled ${NO_DIFF_LABEL}, so there is nothing for the factory to build; keep one (${NO_DIFF_LABEL} or ${config.queueLabel})`;
  return labels.includes(WORK_CHAIN_LABEL)
    ? `this ticket is labelled for both the work chain and the factory; keep one (${WORK_CHAIN_LABEL} or ${config.queueLabel})`
    : null;
}

export function checkIntake(issue: IssueFacts, config: Config): string[] {
  const problems: string[] = [];
  if (issue.isPullRequest) problems.push(`#${issue.number} is a pull request, not an issue`);
  if (issue.state !== "open") problems.push(`#${issue.number} is ${issue.state}, not open`);
  if (!issue.labels.includes(config.queueLabel)) problems.push(`missing the ${config.queueLabel} label`);
  const clash = labelClash(issue.labels, config);
  if (clash !== null) problems.push(clash);

  const surfaces = issue.labels.filter((l) => l.startsWith("surface:")).map((l) => l.slice("surface:".length));
  if (surfaces.length !== 1) {
    problems.push(`needs exactly one surface:* label, found ${surfaces.length}`);
  } else if (!config.surfaces.includes(surfaces[0] as string)) {
    problems.push(`surface:${surfaces[0]} is not one of ${config.surfaces.join(", ")}`);
  }

  if (!/acceptance criteria/i.test(issue.body) && !/^\s*- \[[ x]\]/m.test(issue.body)) {
    problems.push("body has no acceptance criteria (a heading or a checklist)");
  }
  // A native sub-issue parent is the real link; the body line is the fallback.
  if (issue.parentIssueUrl === null && !/\b(parent|spec)\b[^\n]*#\d+/i.test(issue.body)) {
    problems.push("body has no parent spec link (a line naming parent or spec with an #issue)");
  }
  return problems;
}

export const surfaceOf = (labels: string[]): string | null =>
  labels.find((l) => l.startsWith("surface:"))?.slice("surface:".length) ?? null;
