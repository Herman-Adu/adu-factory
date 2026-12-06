// Merge gate: has Copilot reviewed the head sha about to merge? Pure, no I/O.
// GitHub cannot enforce this (the ruleset's copilot_code_review rule only
// triggers reviews), so finish-work calls `worktree.mjs gate <pr> <sha>` and
// merges only on exit 0. Fails closed: anything missing or ambiguous is a refusal.

export const COPILOT = "copilot-pull-request-reviewer[bot]";

// A dismissed review no longer stands, a pending one was never submitted.
const standing = (reviews) =>
  (reviews ?? []).filter((r) => r?.user?.login === COPILOT && r.state !== "PENDING" && r.state !== "DISMISSED");

/**
 * @param {object} input
 * @param {object[]} input.reviews        REST `pulls/<n>/reviews`.
 * @param {string} input.head             The PR's current head sha.
 * @param {string} [input.expectedHead]   The sha the caller cleared; a different head is refused.
 * @param {string[]} [input.headParents]  Parents of the head commit.
 * @param {boolean} [input.mergesOnlyBase] Every parent after the first is already on the base branch.
 * @param {object[]} [input.timeline]    REST issue timeline; with headDate, tells "never requested" from "still running".
 * @param {string} [input.headDate]       Commit date of the head.
 * @returns {{ ok: boolean, waived?: boolean, requested?: boolean, reason: string }}
 */
export function copilotReviewVerdict({ reviews, head, expectedHead, headParents = [], mergesOnlyBase = false, timeline, headDate }) {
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

  // A failed review is either queued or was never asked for; the timeline says which.
  if (timeline && headDate) {
    // A Copilot review of this head, even a dismissed one, answered the requests before it;
    // only a request after it is outstanding.
    const answeredAt = (reviews ?? [])
      .filter((r) => r?.user?.login === COPILOT && r.commit_id === head && r.state !== "PENDING")
      .map((r) => Date.parse(r.submitted_at))
      .filter(Number.isFinite);
    const since = Math.max(Date.parse(headDate), ...answeredAt);
    // Only a request for Copilot counts: a human or team review_requested says nothing about it.
    const forCopilot = (e) => /^copilot/i.test(e?.requested_reviewer?.login ?? "") && !e?.requested_team;
    const requested = timeline.some(
      (e) => ((e?.event === "review_requested" && forCopilot(e)) || e?.event === "copilot_work_started") && Date.parse(e.created_at) >= since,
    );
    if (!requested) {
      return { ok: false, requested, reason: `Copilot review never requested for head ${head}: no review_requested or copilot_work_started since its commit (${headDate}). Re-request once, then ask the owner; do not keep polling` };
    }
    return { ok: false, requested, reason: `Copilot review requested for head ${head} but not yet submitted; keep waiting` };
  }

  if (mine.length === 0) return { ok: false, reason: `no Copilot review on the PR; head is ${head}` };
  const seen = [...new Set(mine.map((r) => r.commit_id))].join(", ");
  return { ok: false, reason: `Copilot reviewed older commits (${seen}), not head ${head}` };
}
