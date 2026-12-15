// The deterministic half of the reviewers: what a review must say, how the spine accepts it, the file
// it is written to, and which stage the job goes to once every routed reviewer has spoken. Pure: no
// model runs here, so every rule is unit-testable.
import { z } from "zod";

import type { Config, Job, Stage, Verdict } from "./schemas.ts";
import { refusal } from "./stages.ts";

export const REVIEW_VERDICTS = ["APPROVE", "CHANGES", "REJECT", "ESCALATE"] as const;

const SUMMARY_MIN = 3;
const SUMMARY_MAX = 5;

/** What a reviewer may answer. */
export const reviewSchema = z
  .strictObject({
    verdict: z.enum(REVIEW_VERDICTS),
    summary: z.array(z.string().min(1).max(400)).min(SUMMARY_MIN).max(SUMMARY_MAX),
    findings: z
      .array(
        z.strictObject({
          file: z.string().min(1).max(300),
          line: z.number().int().min(1),
          text: z.string().min(1).max(1500),
        }),
      )
      .max(40),
    injection_suspected: z.boolean(),
  })
  .superRefine((r, ctx) => {
    if (r.verdict === "CHANGES" && r.findings.length === 0) {
      ctx.addIssue({ code: "custom", path: ["findings"], message: "CHANGES needs at least one finding: the builder has nothing to act on otherwise" });
    }
  });
export type Review = z.infer<typeof reviewSchema>;

/** The `--json-schema` argument, generated from the schema. Claude Code's validator refuses the `$schema` stamp. */
export function reviewJsonSchema(): Record<string, unknown> {
  const { $schema: _stamp, ...rest } = z.toJSONSchema(reviewSchema) as Record<string, unknown>;
  return rest;
}

export type AcceptedReview = { ok: true; review: Review } | { ok: false; reason: string };

/** A review counts only from a run that finished cleanly with output that parses. */
export function acceptReview(run: unknown): AcceptedReview {
  if (typeof run !== "object" || run === null || Array.isArray(run)) return { ok: false, reason: "the run result is not an object" };
  const r = run as Record<string, unknown>;
  if (r["subtype"] !== "success") return { ok: false, reason: `the run ended with subtype ${JSON.stringify(r["subtype"])}, not success (a turn or budget cap, or an error)` };
  if (r["is_error"] !== false) return { ok: false, reason: "the run reported is_error" };
  const parsed = reviewSchema.safeParse(r["structured_output"]);
  if (!parsed.success) return { ok: false, reason: `structured_output is not a valid review: ${z.prettifyError(parsed.error)}` };
  return { ok: true, review: parsed.data };
}

/**
 * The verdict the spine records. A reviewer that suspects an injection in the ticket or the diff has been
 * aimed at, so what it concluded cannot be trusted: a person decides.
 */
export function decideReview(review: Review): { verdict: Verdict; override: string | null } {
  if (review.injection_suspected && review.verdict !== "ESCALATE") {
    return { verdict: "ESCALATE", override: `injection suspected: ${review.verdict} became ESCALATE` };
  }
  return { verdict: review.verdict, override: null };
}

/** `reviewer-ui` is the `ui` lens: the file is `review-ui.md`. */
export const lensOf = (agent: string): string => agent.replace(/^reviewer-/, "");

/** Where a round's reviews live, relative to the job folder. */
export const reviewDir = (round: number): string => `round-${round}`;
export const reviewFile = (round: number, agent: string): string => `${reviewDir(round)}/review-${lensOf(agent)}.md`;

/** The file a person and the next builder read. The first line is the verdict, as in build.md. */
export function renderReview(agent: string, review: Review, verdict: Verdict, override: string | null): string {
  const lines = [`VERDICT: ${verdict}`, "", `# ${agent}`, ""];
  if (override !== null) lines.push(`Spine override: ${override}. The reviewer said ${review.verdict}.`, "");
  lines.push("## Summary", ...review.summary.map((s) => `- ${s}`), "", "## Findings");
  lines.push(...(review.findings.length === 0 ? ["None."] : review.findings.map((f) => `- ${f.file}:${f.line}: ${f.text}`)));
  return `${lines.join("\n")}\n`;
}

/** The first stage the existing rules allow, once every routed reviewer has a verdict this round. Null while one is missing. */
export function nextAfterReview(job: Job, config: Config): Stage | null {
  for (const to of ["approve", "build", "needs-human"] as const) {
    if (refusal(job, to, config) === null) return to;
  }
  return null;
}
