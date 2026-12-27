// The deterministic half of the reviewers: what a review must say, how the spine accepts it, the file
// it is written to, and which stage the job goes to once every routed reviewer has spoken. Pure: no
// model runs here, so every rule is unit-testable.
import { z } from "zod";

import { pageProblem, pageSchema, type Screenshot } from "./page.ts";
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

const baseSchema = z.strictObject({
  verdict: z.enum(REVIEW_VERDICTS),
  summary: z.array(z.string().min(1).max(400)).min(SUMMARY_MIN).max(SUMMARY_MAX),
  findings: z.array(findingSchema).max(40),
  injection_suspected: z.boolean(),
});

/** A review already on disk: it was accepted against its own round's list, so only the shape is checked. */
const storedReviewSchema = baseSchema.extend({ earlier: z.array(earlierAnswerSchema).optional(), page: pageSchema.optional() });
type StoredReview = z.infer<typeof storedReviewSchema>;

/** `earlier` has one answer per earlier finding; it is empty when there were none. */
export type Review = StoredReview & { earlier: EarlierAnswer[] };

/** What a reviewer may answer, when it was given `earlierCount` findings of its own to settle, and a running page to look at when `looks`. */
function reviewSchema(earlierCount: number, looks: boolean): z.ZodType<StoredReview> {
  const shape = baseSchema.extend({
    ...(earlierCount === 0 ? {} : { earlier: z.array(earlierAnswerSchema).length(earlierCount) }),
    ...(looks ? { page: pageSchema } : {}),
  }) as z.ZodType<StoredReview>;
  return shape.superRefine((r, ctx) => {
    const answers = r.earlier ?? [];
    // With the length fixed, no repeat and nothing above the count means every finding is answered once.
    if (new Set(answers.map((a) => a.n)).size !== answers.length || answers.some((a) => a.n > earlierCount)) {
      ctx.addIssue({ code: "custom", path: ["earlier"], message: `answer each earlier finding, 1 to ${earlierCount}, exactly once` });
    }
    if (r.verdict === "CHANGES" && r.findings.length === 0 && !answers.some((a) => a.status === "open")) {
      ctx.addIssue({ code: "custom", path: ["findings"], message: "CHANGES needs at least one finding, new or still open: the builder has nothing to act on otherwise" });
    }
  });
}

/** The `--json-schema` argument, generated from the schema. Claude Code's validator refuses the `$schema` stamp. */
export function reviewJsonSchema(earlierCount: number, looks = false): Record<string, unknown> {
  const { $schema: _stamp, ...rest } = z.toJSONSchema(reviewSchema(earlierCount, looks)) as Record<string, unknown>;
  return rest;
}

export type AcceptedReview = { ok: true; review: Review } | { ok: false; reason: string };

/**
 * A review counts only from a run that finished cleanly with output that parses and settles all `earlierCount` findings.
 * `taken` is for a reviewer that was given a running page: the screenshots its run left, which must bear out what it says it saw. A
 * suspected injection counts without them, because stopping at once is the right answer to one. A page the reviewer could not look at
 * sinks only its APPROVE: the branch may be what broke the page, and then the builder has to hear of it.
 */
export function acceptReview(run: unknown, earlierCount: number, taken: Screenshot[] | null = null): AcceptedReview {
  const accepted = acceptWith(reviewSchema(earlierCount, taken !== null), run);
  if (!accepted.ok || taken === null || accepted.review.injection_suspected) return accepted;
  const { page, verdict } = accepted.review;
  const problem = page === undefined || (page.outcome === "could-not-view" && verdict !== "APPROVE") ? null : pageProblem(page, taken);
  return problem === null ? accepted : { ok: false, reason: problem };
}

function acceptWith(schema: z.ZodType<StoredReview>, run: unknown): AcceptedReview {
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
  /** The reviewer withheld its APPROVE while this was open, so the branch cannot pass until it is settled. Otherwise it is a note. */
  blocking: boolean;
}

/**
 * Each earlier finding with the answer `review` gave it, matched by its 1-based number. An unanswered one is open,
 * and a review that suspected an injection is not trusted to have answered any.
 */
function settle(earlier: EarlierFinding[], review: Review): { finding: EarlierFinding; status: EarlierAnswer["status"]; note: string | null }[] {
  const byNumber = new Map((review.injection_suspected ? [] : review.earlier).map((a) => [a.n, a]));
  return earlier.map((finding, i) => {
    const a = byNumber.get(i + 1);
    return { finding, status: a?.status ?? "open", note: a?.note ?? null };
  });
}

/**
 * What `agent` must settle this round: the findings of all its earlier reviews, less those it has since called
 * fixed or withdrawn. Every finding a review leaves open under a verdict other than APPROVE blocks from then on;
 * that is the reviewer's own verdict, since the spine may have recorded another. A review that suspected an
 * injection is not trusted to settle anything, and what it found blocks whatever it concluded. A round without a review (its
 * gate failed) adds nothing, and neither does a verdict a person set by hand, which has no raw file. Throws when
 * a stored review cannot be read.
 */
export function earlierFindings(job: Job, agent: string, readRaw: (file: string) => unknown): EarlierFinding[] {
  let open: EarlierFinding[] = [];
  for (const v of job.verdicts) {
    if (v.agent !== agent || v.round >= job.round || v.raw === undefined) continue;
    const stored = acceptWith(storedReviewSchema, readRaw(v.raw));
    if (!stored.ok) throw new Error(`${v.raw}: ${stored.reason}`);
    const suspect = stored.review.injection_suspected;
    const withheld = stored.review.verdict !== "APPROVE";
    open = [
      ...settle(open, stored.review).filter((s) => s.status === "open").map(({ finding: f }) => ({ ...f, blocking: f.blocking || withheld })),
      ...stored.review.findings.map((f) => ({ ...f, round: v.round, blocking: withheld || suspect })),
    ];
  }
  return open;
}

const oneLine = (f: EarlierFinding): string => `${f.file}:${f.line}: ${f.text}`.replace(/\s+/g, " ");

/** The numbered list a reviewer answers by number. */
export function renderEarlier(earlier: EarlierFinding[]): string {
  const items = earlier.map((f, i) => `${i + 1}. [round ${f.round}, ${f.blocking ? "blocking" : "note"}] ${oneLine(f)}`);
  return `${["# Your earlier findings, not settled yet", "", ...items].join("\n")}\n`;
}

/**
 * The verdict the spine records. A reviewer that suspects an injection in the ticket or the diff has been
 * aimed at, so what it concluded cannot be trusted: a person decides. One that approves while its own
 * blocking finding is still open contradicts itself, and the open finding wins. With `appDown`, for a reviewer that looks at
 * pages, the branch's app did not come up: an APPROVE would pass a page that nobody saw, so a person decides.
 */
export function decideReview(review: Review, earlier: EarlierFinding[], appDown = false): { verdict: Verdict; override: string | null } {
  if (review.injection_suspected && review.verdict !== "ESCALATE") {
    return { verdict: "ESCALATE", override: `injection suspected: ${review.verdict} became ESCALATE` };
  }
  const unfixed = settle(earlier, review).filter((s) => s.status === "open" && s.finding.blocking).length;
  if (review.verdict === "APPROVE" && unfixed > 0) {
    return { verdict: "CHANGES", override: `${unfixed} blocking earlier finding(s) still open: APPROVE became CHANGES` };
  }
  if (review.verdict === "APPROVE" && appDown) {
    return { verdict: "ESCALATE", override: "the app did not come up, so nobody looked at the page: APPROVE became ESCALATE" };
  }
  return { verdict: review.verdict, override: null };
}

/** `reviewer-ui` is the `ui` lens: the file is `review-ui.md`. */
export const lensOf = (agent: string): string => agent.replace(/^reviewer-/, "");

/** The branch diff of a round, beside its reviews: written by the review run, read by the reviewers and the approver. */
export const DIFF_FILE = "diff.patch";
/** Where a round's reviews live, relative to the job folder. */
export const reviewDir = (round: number): string => `round-${round}`;
export const reviewFile = (round: number, agent: string): string => `${reviewDir(round)}/review-${lensOf(agent)}.md`;
/** The list handed to the reviewer. Not named `review-`: the builder reads those, and gets the outcome instead. */
export const earlierFile = (round: number, agent: string): string => `${reviewDir(round)}/earlier-${lensOf(agent)}.md`;
/** The screenshots a page-viewing reviewer took, relative to the round's folder. */
export const pageFolder = (agent: string): string => `page-${lensOf(agent)}`;
/** What the branch's app printed while it was up for the round's review, relative to the round's folder. */
export const APP_LOG = "app.log";

/** The file a person and the next builder read. The first line is the verdict, as in build.md. `page` is from `renderPage`, for a reviewer that looks at pages. */
export function renderReview(agent: string, review: Review, verdict: Verdict, override: string | null, earlier: EarlierFinding[], page: string[] | null = null): string {
  const lines = [`VERDICT: ${verdict}`, "", `# ${agent}`, ""];
  if (override !== null) lines.push(`Spine override: ${override}. The reviewer said ${review.verdict}.`, "");
  lines.push("## Summary", ...review.summary.map((s) => `- ${s}`), "");
  if (page !== null) lines.push("## Page", ...page, "");
  if (earlier.length > 0) {
    lines.push("## Earlier findings", ...settle(earlier, review).map(({ finding, status, note }) =>
      `- ${status === "open" ? `still open, ${finding.blocking || review.verdict !== "APPROVE" ? "blocking" : "note"}` : status}: ${oneLine(finding)}${note === null ? "" : ` (${note})`}`), "");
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
