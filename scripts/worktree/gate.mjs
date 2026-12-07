// Merge gate: has Copilot reviewed the head sha about to merge? Pure, no I/O.
// GitHub cannot enforce this (the ruleset's copilot_code_review rule only
// triggers reviews), so finish-work calls `worktree.mjs gate <pr> <sha>` and
// merges only on exit 0. Fails closed: anything missing or ambiguous is a refusal.

export const COPILOT = "copilot-pull-request-reviewer[bot]";

const COPILOT_RUN = "dynamic/agents/copilot-pull-request-reviewer";

// When Copilot last submitted one of these reviews; -Infinity if never.
const lastReviewAt = (reviews) =>
  Math.max(-Infinity, ...reviews.map((r) => Date.parse(r.submitted_at)).filter(Number.isFinite));

// A pending review was never submitted.
const submittedByCopilot = (reviews) => (reviews ?? []).filter((r) => r?.user?.login === COPILOT && r.state !== "PENDING");

// Was a review asked for this head and not yet delivered? true, false, or undefined
// when the evidence cannot say. A commit date does not say when a sha became the PR
// head, so only the head's own workflow runs tie anything to it (adu-factory#59).
function outstandingRequest({ reviews, head, headRef, timeline, runs }) {
  if (!runs) return undefined;
  const submitted = submittedByCopilot(reviews);
  const headRuns = runs.filter((r) => r?.head_sha === head);
  const headReviewedAt = lastReviewAt(submitted.filter((r) => r.commit_id === head));

  // Copilot's own run on this sha is direct evidence, unless a review of it already landed after.
  if (headRuns.some((r) => r.path === COPILOT_RUN && Date.parse(r.created_at) > headReviewedAt)) return true;

  // The first run this head triggered on the PR; Infinity if none.
  const arrivedAt = Math.min(
    ...headRuns.filter((r) => r.event === "pull_request" && r.head_branch === headRef).map((r) => Date.parse(r.created_at)),
  );
  // A review that landed before this head arrived answered every request before it.
  const settledAt = Number.isFinite(arrivedAt)
    ? lastReviewAt(submitted.filter((r) => Date.parse(r.submitted_at) <= arrivedAt))
    : -Infinity;
  // Only a request for Copilot counts: a human or team review_requested says nothing about it.
  const forCopilot = (e) => /^copilot/i.test(e?.requested_reviewer?.login ?? "") && !e?.requested_team;
  const open = timeline
    .filter((e) => (e?.event === "review_requested" && forCopilot(e)) || e?.event === "copilot_work_started")
    .map((e) => ({ event: e.event, at: Date.parse(e.created_at) }))
    .filter((e) => e.at >= headReviewedAt && e.at >= settledAt);
  if (open.length === 0) return false;

  // Only a request made after the head arrived is surely for it; copilot_work_started can lag from the previous head.
  return open.some((e) => e.event === "review_requested" && e.at >= arrivedAt) ? true : undefined;
}

// A dismissed review no longer stands, a pending one was never submitted.
const standing = (reviews) => submittedByCopilot(reviews).filter((r) => r.state !== "DISMISSED");

/**
 * @param {object} input
 * @param {object[]} input.reviews        REST `pulls/<n>/reviews`.
 * @param {string} input.head             The PR's current head sha.
 * @param {string} [input.expectedHead]   The sha the caller cleared; a different head is refused.
 * @param {string[]} [input.headParents]  Parents of the head commit.
 * @param {boolean} [input.mergesOnlyBase] Every parent after the first is already on the base branch.
 * @param {object[]} [input.timeline]     REST issue timeline; tells "never requested" from "still running".
 * @param {object[]} [input.runs]         REST `actions/runs` for the head sha.
 * @param {string} [input.headRef]        The PR's head branch.
 * @returns {{ ok: boolean, waived?: boolean, requested?: boolean, reason: string }}
 */
export function copilotReviewVerdict({ reviews, head, expectedHead, headParents = [], mergesOnlyBase = false, timeline, runs, headRef }) {
  if (!head) return { ok: false, reason: "no head sha to check" };
  if (expectedHead && expectedHead !== head) {
    return { ok: false, reason: `head moved: cleared ${expectedHead}, PR is now at ${head}` };
  }
  const mine = standing(reviews);
  if (mine.some((r) => r.commit_id === head)) return { ok: true, reason: `Copilot reviewed ${head}` };

  // Waiver (decided 2026-12-01): a head that only merges main (update-branch)
  // is never re-reviewed. Accept it only when its first parent, the branch tip
  // before the merge, carries a Copilot review and every other parent is
  // already on the base branch.
  if (headParents.length > 1 && mergesOnlyBase && mine.some((r) => r.commit_id === headParents[0])) {
    return { ok: true, waived: true, reason: `${head} only merges main; Copilot reviewed ${headParents[0]}` };
  }

  // A failed review is either queued or was never asked for; the timeline and runs say which.
  if (timeline) {
    const requested = outstandingRequest({ reviews, head, headRef, timeline, runs });
    if (requested === false) {
      return { ok: false, requested, reason: `Copilot review never requested for head ${head}: no Copilot run for it and no unanswered request. Re-request once, then ask the owner; do not keep polling` };
    }
    if (requested === undefined) {
      return { ok: false, reason: `cannot tell whether a Copilot review was requested for head ${head}: the timeline and workflow runs do not settle it; keep waiting, then ask the owner` };
    }
    return { ok: false, requested, reason: `Copilot review requested for head ${head} but not yet submitted; keep waiting` };
  }

  if (mine.length === 0) return { ok: false, reason: `no Copilot review on the PR; head is ${head}` };
  const seen = [...new Set(mine.map((r) => r.commit_id))].join(", ");
  return { ok: false, reason: `Copilot reviewed older commits (${seen}), not head ${head}` };
}
