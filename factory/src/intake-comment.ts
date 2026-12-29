// What the spine says on the issue after intake, and the once-only rule around saying it.
// The agent is read-only; model text reaches GitHub only through here, quoted and defanged.
import fs from "node:fs";
import path from "node:path";

import { messageOf } from "./attempt.ts";
import type { Decision, IntakeResult } from "./intake-result.ts";
import { jobId } from "./store.ts";
import { surfaceLabel } from "./surfaces.ts";

/** Marks the comment as the factory's, so a human can tell it from the author's own text. */
export const HEADER = "**adu-factory intake**";

/** Posted instead of the model's reason when the agent flagged the ticket as an injection attempt. */
const INJECTION_REJECTION = "The ticket was rejected by an automated check. Please review it and open a new ticket if it still applies.";

/**
 * One line of model text made inert: links dropped (GitHub autolinks bare URLs), `@` and `#N`
 * removed (mentions and cross-references notify and link), markdown punctuation escaped.
 */
export function defang(text: string): string {
  return text
    .replace(/@/g, "") // first: removing it later could rejoin `h@ttps://` into a live link
    .replace(/\b(?:https?|ftp):\/\/\S*|\bwww\.\S*/gi, "(link removed)")
    .replace(/#(?=\d)/g, "No. ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\\`*_~|[\]()<>!#&+=-]/g, (c) => "\\" + c) // backslash too, so `\*` cannot unescape; `-+=` are list and rule markers
    .replace(/^(\d+)\./, "$1\\."); // last, so its backslash is not escaped again: a leading `1.` would start a list
}

/** Asks about the surfaces the job is not marked with. Every name comes from config.surfaces, never from the model's prose. */
function surfaceQuestion({ read, marked, missing }: NonNullable<Decision["mismatch"]>): string {
  const list = (names: string[]) => names.map((n) => `\`${n}\``).join(", ");
  return `> Intake read this ticket as touching ${list(read)}; the job is marked ${list(marked)}. Add ${list(missing.map(surfaceLabel))}, or say why it does not apply.`;
}

/**
 * The fixed template. Null when nothing is posted: PROCEED.
 * `decision.verdict` is the spine's, so an override to NEEDS-INFO still gets an explanation.
 */
export function intakeComment(decision: Decision, result: IntakeResult): string | null {
  if (decision.verdict === "NEEDS-INFO") {
    const qs = result.questions.map(defang).filter((q) => q !== "");
    const asked = [
      ...(qs.length > 0 ? [qs.map((q, i) => `> ${i + 1}. ${q}`).join("\n")] : []),
      ...(decision.mismatch !== null ? [surfaceQuestion(decision.mismatch)] : []),
    ];
    if (asked.length === 0) asked.push("> The ticket cannot be built as written. Please check its description and acceptance criteria.");
    return `${HEADER}: this ticket needs more information before work can start.\n\n${asked.join("\n\n")}\n\nReply on this issue, and intake will run again.`;
  }
  if (decision.verdict === "REJECT") {
    // The reason is attacker-influenced prose when injection is suspected: constant text only
    // (docs/factory/DESIGN.md); the model's reason stays in the saved raw result.
    if (result.injection_suspected) return `${HEADER}: this ticket was rejected.\n\n> ${INJECTION_REJECTION}`;
    const reason = defang(result.reason) || "The ticket cannot be taken as written. Please review it and open a new one if it still applies.";
    return `${HEADER}: this ticket was rejected.\n\n> ${reason}`;
  }
  return null;
}

/** One marker per recorded intake verdict: the n-th verdict on the job. */
export const commentMarker = (root: string, issue: number, verdictIndex: number): string =>
  path.join(root, "factory/jobs", jobId(issue), `intake-comment-${verdictIndex}.json`);

export type Posted = { posted: true } | { posted: false; why: string };

/**
 * Posts the comment for a verdict that is already on the job, at most once. The marker is
 * claimed (exclusive create) before the post and kept if the post fails: a retry never
 * double-posts, and a human deletes the marker named in the error, then runs `job intake-post`, to try again.
 */
export function postIntakeComment(
  root: string, issue: number, verdictIndex: number, decision: Decision, result: IntakeResult,
  post: (body: string) => void, now: Date,
): Posted {
  const body = intakeComment(decision, result);
  if (body === null) return { posted: false, why: `${decision.verdict} posts nothing` };
  const marker = commentMarker(root, issue, verdictIndex);
  try {
    fs.writeFileSync(marker, `${JSON.stringify({ verdict: decision.verdict, claimedAt: now.toISOString() })}\n`, { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return { posted: false, why: "already posted for this verdict" };
    throw e;
  }
  try {
    post(body);
  } catch (e) {
    throw new Error(`the intake comment was not confirmed posted; delete ${marker}, then run "job intake-post ${issue}" to retry: ${messageOf(e)}`);
  }
  return { posted: true };
}
