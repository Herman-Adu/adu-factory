// The deterministic half of the reviewers: what a review must say, how the spine accepts it, the file
// it is written to, and which stage the job goes to once every routed reviewer has spoken. Pure: no
// model runs here, so every rule is unit-testable.
import { z } from "zod";

import type { Config, Job, Stage, Verdict } from "./schemas.ts";
import { refusal } from "./stages.ts";

export const REVIEW_VERDICTS = ["APPROVE", "CHANGES", "REJECT", "ESCALATE"] as const;

const SUMMARY_MIN = 3;
const SUMMARY_MAX = 5;

const findingSchema = z.strictObject({
  file: z.string().min(1).max(300),
  line: z.number().int().min(1),
  text: z.string().min(1).max(1500),
});

/** What became of one earlier finding. `n` is its number in the list the reviewer was given. */
const earlierAnswerSchema = z.strictObject({
  n: z.number().int().min(1),
  status: z.enum(["fixed", "open", "withdrawn"]),
  note: z.string().min(1).max(600),
});
type EarlierAnswer = z.infer<typeof earlierAnswerSchema>;

const fields = {
  verdict: z.enum(REVIEW_VERDICTS),
  summary: z.array(z.string().min(1).max(400)).min(SUMMARY_MIN).max(SUMMARY_MAX),
  findings: z.array(findingSchema).max(40),
  injection_suspected: z.boolean(),
};

export interface Review {
  verdict: (typeof REVIEW_VERDICTS)[number];
  summary: string[];
  findings: z.infer<typeof findingSchema>[];
  injection_suspected: boolean;
  /** One answer per earlier finding; empty when there were none. */
  earlier: EarlierAnswer[];
}
type RawReview = Omit<Review, "earlier"> & { earlier?: EarlierAnswer[] | undefined };

/** What a reviewer may answer, when it was given `earlier` findings of its own to settle. */
function reviewSchema(earlier: number): z.ZodType<RawReview> {
  const shape: z.ZodType<RawReview> = earlier === 0
    ? z.strictObject(fields)
    : z.strictObject({ ...fields, earlier: z.array(earlierAnswerSchema).length(earlier) });
  return shape.superRefine((r, ctx) => {
    const answers = r.earlier ?? [];
    // With the length fixed, no repeat and nothing above the count means every finding is answered once.
    if (new Set(answers.map((a) => a.n)).size !== answers.length || answers.some((a) => a.n > earlier)) {
      ctx.addIssue({ code: "custom", path: ["earlier"], message: `answer each earlier finding, 1 to ${earlier}, exactly once` });
    }
    if (r.verdict === "CHANGES" && r.findings.length === 0 && !answers.some((a) => a.status === "open")) {
      ctx.addIssue({ code: "custom", path: ["findings"], message: "CHANGES needs at least one finding, new or still open: the builder has nothing to act on otherwise" });
    }
  });
}

/** The `--json-schema` argument, generated from the schema. Claude Code's validator refuses the `$schema` stamp. */
export function reviewJsonSchema(earlier: number): Record<string, unknown> {
  const { $schema: _stamp, ...rest } = z.toJSONSchema(reviewSchema(earlier)) as Record<string, unknown>;
  return rest;
}

export type AcceptedReview = { ok: true; review: Review } | { ok: false; reason: string };

/** A review counts only from a run that finished cleanly with output that parses and settles all `earlier` findings. */
export function acceptReview(run: unknown, earlier = 0): AcceptedReview {
  return acceptWith(reviewSchema(earlier), run);
}

function acceptWith(schema: z.ZodType<RawReview>, run: unknown): AcceptedReview {
  if (typeof run !== "object" || run === null || Array.isArray(run)) return { ok: false, reason: "the run result is not an object" };
  const r = run as Record<string, unknown>;
  if (r["subtype"] !== "success") return { ok: false, reason: `the run ended with subtype ${JSON.stringify(r["subtype"])}, not success (a turn or budget cap, or an error)` };
  if (r["is_error"] !== false) return { ok: false, reason: "the run reported is_error" };
  const parsed = schema.safeParse(r["structured_output"]);
  if (!parsed.success) return { ok: false, reason: `structured_output is not a valid review: ${z.prettifyError(parsed.error)}` };
  return { ok: true, review: { ...parsed.data, earlier: parsed.data.earlier ?? [] } };
}

/** A finding this reviewer made in an earlier round and has not settled since. */
export interface EarlierFinding extends z.infer<typeof findingSchema> {
  round: number;
  /** It came with a CHANGES verdict, so the branch cannot pass while it is open. Otherwise it was a note. */
  blocking: boolean;
}

/** A review already on disk: it was accepted against its own round's list, so only the shape is checked here. */
const storedReviewSchema: z.ZodType<RawReview> = z.strictObject({ ...fields, earlier: z.array(earlierAnswerSchema).optional() });

/**
 * What `agent` must settle this round: the findings of all its earlier reviews, less those it has since called
 * fixed or withdrawn. An unanswered one stays open. A round without a review (its gate failed) adds nothing, and
 * neither does a verdict a person set by hand, which has no raw file. Throws when a stored review cannot be read.
 */
export function earlierFindings(job: Job, agent: string, readRaw: (file: string) => unknown): EarlierFinding[] {
  let open: EarlierFinding[] = [];
  for (const v of job.verdicts) {
    if (v.agent !== agent || v.round >= job.round || v.raw === undefined) continue;
    const stored = acceptWith(storedReviewSchema, readRaw(v.raw));
    if (!stored.ok) throw new Error(`${v.raw}: ${stored.reason}`);
    const settled = new Set(stored.review.earlier.filter((a) => a.status !== "open").map((a) => a.n));
    open = [
      ...open.filter((_, i) => !settled.has(i + 1)),
      ...stored.review.findings.map((f) => ({ ...f, round: v.round, blocking: v.verdict === "CHANGES" })),
    ];
  }
  return open;
}

const oneLine = (f: EarlierFinding): string => `${f.file}:${f.line}: ${f.text}`.replace(/\s+/g, " ");

/** The numbered list a reviewer answers by number. */
export function renderEarlier(earlier: EarlierFinding[]): string {
  const items = earlier.map((f, i) => `${i + 1}. [round ${f.round}, ${f.blocking ? "asked for CHANGES" : "note"}] ${oneLine(f)}`);
  return `${["# Your earlier findings, not settled yet", "", ...items].join("\n")}\n`;
}

/**
 * The verdict the spine records. A reviewer that suspects an injection in the ticket or the diff has been
 * aimed at, so what it concluded cannot be trusted: a person decides. One that approves while its own request
 * for changes is still open contradicts itself, and the open finding wins.
 */
export function decideReview(review: Review, earlier: EarlierFinding[]): { verdict: Verdict; override: string | null } {
  if (review.injection_suspected && review.verdict !== "ESCALATE") {
    return { verdict: "ESCALATE", override: `injection suspected: ${review.verdict} became ESCALATE` };
  }
  const unfixed = review.earlier.filter((a) => a.status === "open" && earlier[a.n - 1]?.blocking).length;
  if (review.verdict === "APPROVE" && unfixed > 0) {
    return { verdict: "CHANGES", override: `${unfixed} earlier finding(s) still open: APPROVE became CHANGES` };
  }
  return { verdict: review.verdict, override: null };
}

/** `reviewer-ui` is the `ui` lens: the file is `review-ui.md`. */
export const lensOf = (agent: string): string => agent.replace(/^reviewer-/, "");

/** Where a round's reviews live, relative to the job folder. */
export const reviewDir = (round: number): string => `round-${round}`;
export const reviewFile = (round: number, agent: string): string => `${reviewDir(round)}/review-${lensOf(agent)}.md`;
/** The list handed to the reviewer. Not named `review-`: the builder reads those, and gets the outcome instead. */
export const earlierFile = (round: number, agent: string): string => `${reviewDir(round)}/earlier-${lensOf(agent)}.md`;

/** The file a person and the next builder read. The first line is the verdict, as in build.md. */
export function renderReview(agent: string, review: Review, verdict: Verdict, override: string | null, earlier: EarlierFinding[]): string {
  const lines = [`VERDICT: ${verdict}`, "", `# ${agent}`, ""];
  if (override !== null) lines.push(`Spine override: ${override}. The reviewer said ${review.verdict}.`, "");
  lines.push("## Summary", ...review.summary.map((s) => `- ${s}`), "");
  if (earlier.length > 0) {
    const answers = new Map(review.earlier.map((a) => [a.n, a]));
    lines.push("## Earlier findings", ...earlier.map((f, i) => {
      const a = answers.get(i + 1);
      return `- ${a === undefined || a.status === "open" ? "still open" : a.status}: ${oneLine(f)}${a === undefined ? "" : ` (${a.note})`}`;
    }), "");
  }
  lines.push("## Findings");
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
