// The deterministic half of the approver: what its answer must say, how the spine accepts it, and the
// file it is written to. Pure: no model runs here, so every rule is unit-testable.
import { z } from "zod";

import type { Verdict } from "./schemas.ts";

export const APPROVE_VERDICTS = ["APPROVE", "ESCALATE"] as const;

/** What the approver may answer. An ESCALATE carries the one question a person must answer. */
export const approveSchema = z
  .strictObject({
    verdict: z.enum(APPROVE_VERDICTS),
    summary: z.array(z.string().min(1).max(400)).min(3).max(5),
    question: z.string().min(1).max(1500).optional(),
    injection_suspected: z.boolean(),
  })
  .superRefine((a, ctx) => {
    if (a.verdict === "ESCALATE" && a.question === undefined) {
      ctx.addIssue({ code: "custom", path: ["question"], message: "ESCALATE needs a question: a person has nothing to answer otherwise" });
    }
    if (a.verdict === "APPROVE" && a.question !== undefined) {
      ctx.addIssue({ code: "custom", path: ["question"], message: "APPROVE has no question; escalate if there is one" });
    }
  });
export type Approval = z.infer<typeof approveSchema>;

/** The `--json-schema` argument, generated from the schema. Claude Code's validator refuses the `$schema` stamp. */
export function approveJsonSchema(): Record<string, unknown> {
  const { $schema: _stamp, ...rest } = z.toJSONSchema(approveSchema) as Record<string, unknown>;
  return rest;
}

export type AcceptedApproval = { ok: true; approval: Approval } | { ok: false; reason: string };

/** An approval counts only from a run that finished cleanly with output that parses. */
export function acceptApproval(run: unknown): AcceptedApproval {
  if (typeof run !== "object" || run === null || Array.isArray(run)) return { ok: false, reason: "the run result is not an object" };
  const r = run as Record<string, unknown>;
  if (r["subtype"] !== "success") return { ok: false, reason: `the run ended with subtype ${JSON.stringify(r["subtype"])}, not success (a turn or budget cap, or an error)` };
  if (r["is_error"] !== false) return { ok: false, reason: "the run reported is_error" };
  const parsed = approveSchema.safeParse(r["structured_output"]);
  if (!parsed.success) return { ok: false, reason: `structured_output is not a valid approval: ${z.prettifyError(parsed.error)}` };
  return { ok: true, approval: parsed.data };
}

export interface Decision {
  verdict: Verdict;
  /** What a person is asked, on the PR. Always set for ESCALATE. */
  question: string | null;
  override: string | null;
}

/** An approver that suspects an injection has been aimed at: its APPROVE cannot be trusted, so a person decides. */
export function decideApproval(a: Approval): Decision {
  if (a.injection_suspected && a.verdict === "APPROVE") {
    return {
      verdict: "ESCALATE",
      question: "The approver suspected an injection in the ticket, the reports or the reviews, so its APPROVE was not trusted. Read its summary in decision.md: is the change safe to merge?",
      override: "injection suspected: APPROVE became ESCALATE",
    };
  }
  return { verdict: a.verdict, question: a.question ?? null, override: null };
}

/** Where a round's decision lives, relative to the job folder. */
export const decisionFile = (round: number): string => `round-${round}/decision.md`;

/** The file a person reads. The first line is the verdict, as in build.md and the reviews. */
export function renderDecision(a: Approval, d: Decision): string {
  const lines = [`VERDICT: ${d.verdict}`, "", "# approver", ""];
  if (d.override !== null) lines.push(`Spine override: ${d.override}. The approver said ${a.verdict}.`, "");
  lines.push("## Summary", ...a.summary.map((s) => `- ${s}`));
  if (d.question !== null) lines.push("", "## Question for a person", "", d.question);
  return `${lines.join("\n")}\n`;
}

/** The comment left on the PR when the approver hands it to a person. */
export const escalationComment = (d: Decision, issue: number): string =>
  `The approver could not approve #${issue} on its own and needs a person.\n\n**Question:** ${d.question ?? "see decision.md"}\n\nReply with \`job feedback ${issue}\` to send it back to build, \`job reject ${issue}\` to end it, or merge the PR yourself.`;
