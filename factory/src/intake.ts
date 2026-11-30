// Deterministic intake: the checks that need no LLM. An empty result means
// the ticket may proceed to the intake agent.
import type { Config } from "./schemas.ts";

export interface IssueFacts {
  number: number;
  state: string;
  isPullRequest: boolean;
  labels: string[];
  body: string;
}

export function checkIntake(issue: IssueFacts, config: Config): string[] {
  const problems: string[] = [];
  if (issue.isPullRequest) problems.push(`#${issue.number} is a pull request, not an issue`);
  if (issue.state !== "open") problems.push(`#${issue.number} is ${issue.state}, not open`);
  if (!issue.labels.includes(config.queueLabel)) problems.push(`missing the ${config.queueLabel} label`);

  const surfaces = issue.labels.filter((l) => l.startsWith("surface:")).map((l) => l.slice("surface:".length));
  if (surfaces.length !== 1) {
    problems.push(`needs exactly one surface:* label, found ${surfaces.length}`);
  } else if (!config.surfaces.includes(surfaces[0] as string)) {
    problems.push(`surface:${surfaces[0]} is not one of ${config.surfaces.join(", ")}`);
  }

  if (!/acceptance criteria/i.test(issue.body) && !/^\s*- \[[ x]\]/m.test(issue.body)) {
    problems.push("body has no acceptance criteria (a heading or a checklist)");
  }
  if (!/\b(parent|spec)\b[^\n]*#\d+/i.test(issue.body)) {
    problems.push("body has no parent spec link (a line naming parent or spec with an #issue)");
  }
  return problems;
}

export const surfaceOf = (labels: string[]): string | null =>
  labels.find((l) => l.startsWith("surface:"))?.slice("surface:".length) ?? null;
