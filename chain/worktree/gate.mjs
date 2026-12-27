// Merge gate: was the head sha about to merge reviewed, by Copilot or (local mode) on record? Pure, no I/O.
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

// A completed run that did not succeed will deliver no review.
const runFailed = (r) => r.status === "completed" && r.conclusion !== "success";

// The runs lookup is repository-wide and PRs can share a head sha. `own` runs name this PR
// alone; `unclear` ones name no PR, or this one among others.
function copilotRunsFor(runs, head, pr) {
  const own = [];
  const unclear = [];
  for (const r of runs ?? []) {
    if (r?.head_sha !== head || r.path !== COPILOT_RUN) continue;
    const prs = (r.pull_requests ?? []).map((p) => p.number);
    if (prs.length === 1 && prs[0] === pr) own.push(r);
    else if (prs.length === 0 || prs.includes(pr)) unclear.push(r);
  }
  return { own, unclear };
}

// Was a review asked for this head and not yet delivered? true, false, or undefined
// when the evidence cannot say. A commit date does not say when a sha became the PR
// head, and a workflow run only that it had by then, so the branch's push record dates it (adu-factory#59).
function outstandingRequest({ reviews, head, pr, timeline, runs, pushes }) {
  if (!runs) return undefined;
  const submitted = submittedByCopilot(reviews);
  const headReviewedAt = lastReviewAt(submitted.filter((r) => r.commit_id === head));

  // Copilot's own run for this PR and sha is direct evidence, unless it failed or a review of it
  // already landed after. A re-run keeps created_at and moves only run_started_at.
  const { own, unclear } = copilotRunsFor(runs, head, pr);
  const live = (r) => !runFailed(r) && Date.parse(r.run_started_at ?? r.created_at) > headReviewedAt;
  if (own.some(live)) return true;

  // When the branch was last pushed to this sha; Infinity if there is no record.
  const pushedAt = (pushes ?? []).filter((p) => p?.after === head).map((p) => Date.parse(p.timestamp)).filter(Number.isFinite);
  const arrivedAt = pushedAt.length ? Math.max(...pushedAt) : Infinity;
  // A review that landed strictly before this head arrived answered every request before it.
  const reviewSettledAt = Number.isFinite(arrivedAt) ? lastReviewAt(submitted.filter((r) => Date.parse(r.submitted_at) < arrivedAt)) : -Infinity;
  // A Copilot run for this head that failed answered the requests before it was created. A re-request
  // made while it was queued or running may have a new run that is not listed yet.
  const failed = own.filter(runFailed);
  const latest = (times) => Math.max(-Infinity, ...times.map((t) => Date.parse(t)).filter(Number.isFinite));
  const failedCreatedAt = latest(failed.map((r) => r.created_at));
  const failedEndedAt = latest(failed.map((r) => r.updated_at));
  // Only a request for Copilot counts: a human or team review_requested says nothing about it.
  const forCopilot = (e) => /^copilot/i.test(e?.requested_reviewer?.login ?? "") && !e?.requested_team;
  const openRequests = timeline
    .filter((e) => (e?.event === "review_requested" && forCopilot(e)) || e?.event === "copilot_work_started")
    .map((e) => ({ event: e.event, at: Date.parse(e.created_at) }))
    // copilot_work_started is the failed run's own echo, so only its end settles that.
    .filter((e) => e.at >= headReviewedAt && e.at >= reviewSettledAt && e.at >= (e.event === "review_requested" ? failedCreatedAt : failedEndedAt));
  // An unfinished run may still deliver, even if it started before a review of this head: runs can
  // overlap. A finished one starting in the same second as that review may or may not have written it.
  const maybeLive = (r) => !runFailed(r) && (r.status !== "completed" || Date.parse(r.run_started_at ?? r.created_at) >= headReviewedAt);
  if (openRequests.length === 0) return [...own, ...unclear].some(maybeLive) ? undefined : false;

  // Only a request made after the head arrived is surely for it; copilot_work_started can lag from
  // the previous head. Timestamps are whole seconds, so a tie with the push or an answer proves nothing.
  const pending = (e) => e.event === "review_requested" && e.at > arrivedAt && e.at > headReviewedAt && e.at > reviewSettledAt && e.at > failedEndedAt;
  return openRequests.some(pending) ? true : undefined;
}

// A dismissed review no longer stands, a pending one was never submitted.
const standing = (reviews) => submittedByCopilot(reviews).filter((r) => r.state !== "DISMISSED");

// The exact subject resolve-review-suggestions commits its fixes with.
export const FIX_SUBJECT = "fix: address PR review suggestions";

// How the gate passed, for the one line both `gate` and `finish` print.
export const verdictTag = (v) => (v.localReview ? " (local review)" : v.ownerWaived ? " (waived by owner)" : v.fixOnly ? ` (fix-only since reviewed ${v.reviewed.slice(0, 7)})` : v.waived ? " (waived)" : "");

// A commit the fix-only rule lets through: a fix commit, or a clean update-branch merge.
const isFixOrBaseMerge = (c) => (c.subject === FIX_SUBJECT && c.parents?.length === 1) || (c.parents?.length > 1 && c.mergesOnlyBase === true);

// Fix-only rule: some standing review of an earlier commit R, and everything since R is a fix commit
// or an update-branch merge. rangeSince(R) is the I/O: null when R is not an ancestor, a throw on any
// git failure; both refuse, and a throw stops the search.
function fixOnlySince(mine, head, rangeSince) {
  for (const reviewed of [...new Set(mine.map((r) => r.commit_id))]) {
    if (!reviewed || reviewed === head) continue;
    let range;
    try {
      range = rangeSince(reviewed);
    } catch {
      return null; // fail closed: an unreadable range ends the evaluation, a later review never rescues it
    }
    const commits = range?.commits;
    if (!Array.isArray(commits) || commits.length === 0) continue;
    if (!commits.every(isFixOrBaseMerge)) continue;
    const files = range.files ?? [];
    const n = commits.length;
    return { ok: true, fixOnly: true, reviewed, reason: `${n} commit${n === 1 ? "" : "s"} since Copilot reviewed ${reviewed}, all fix commits or update-branch merges; changed files: ${files.join(", ") || "none"}` };
  }
  return null;
}

function whyFixOnlyFailed(mine, head, rangeSince) {
  for (const reviewed of [...new Set(mine.map((r) => r.commit_id))]) {
    try {
      const commits = rangeSince(reviewed)?.commits;
      const bad = Array.isArray(commits) ? commits.find((c) => !isFixOrBaseMerge(c)) : undefined;
      if (bad) return `commit ${bad.sha} since reviewed ${reviewed} is not a fix commit: "${bad.subject}"`;
    } catch {
      // unreadable: no detail to add
    }
  }
  return null;
}

/** Owner waiver: never silent, never floating. It names the head it was given for and an admin gave it. */
function ownerWaiver(waive, head) {
  if (!String(waive.reason ?? "").trim()) return { ok: false, waiverRefused: true, reason: "a review waiver needs a non-empty reason" };
  if (waive.sha !== head) return { ok: false, waiverRefused: true, reason: `waiver was given for ${waive.sha ?? "no sha"}, but the PR head is ${head}` };
  if (waive.admin !== true) return { ok: false, waiverRefused: true, reason: "only a repository admin can waive the review" };
  return { ok: true, ownerWaived: true, reason: `owner waived the review of ${head}: ${waive.reason.trim()}` };
}

/** Both modes judge the head the caller cleared and no other: the refusal when there is none or it moved, else null. */
function headProblem(head, expectedHead) {
  if (!head) return { ok: false, reason: "no head sha to check" };
  if (expectedHead && expectedHead !== head) return { ok: false, moved: true, reason: `head moved: cleared ${expectedHead}, PR is now at ${head}` };
  return null;
}

/**
 * Local mode: no Copilot review is coming, so the head needs the local one on record (record.mjs) or the owner's waiver.
 * `finish` asks this before it touches the PR, and the gate asks it again before the merge.
 * @param {object} input
 * @param {string} input.head            The PR's current head sha.
 * @param {string} [input.expectedHead]  The sha the caller cleared; a different head is refused.
 * @param {string|null} [input.reviewed] The commit whose recorded review covers the head: itself, or one it only merges the base into.
 * @param {{ reason?: string, sha?: string, admin?: boolean }} [input.waive] Owner waiver, as in copilot mode.
 * @returns {{ ok: boolean, localReview?: boolean, reviewed?: string, ownerWaived?: boolean, waiverRefused?: boolean, unrecorded?: boolean, moved?: boolean, head?: string, reason: string }}
 *   `unrecorded` means only a review or a (new) waiver helps; without it a refused waiver was not needed.
 */
export function localReviewVerdict({ head, expectedHead, reviewed, waive }) {
  const problem = headProblem(head, expectedHead);
  if (problem) return problem;
  if (reviewed) {
    if (waive && waive.sha !== head) return { ok: false, waiverRefused: true, reason: `waiver was given for ${waive.sha ?? "no sha"}, but the PR head is ${head}, which a review on record covers: it needs no waiver` };
    const reason = reviewed === head ? `a local review is on record for ${head}` : `${head} only merges the base; a local review is on record for ${reviewed}`;
    return { ok: true, localReview: true, head, reviewed, reason };
  }
  if (waive) {
    const v = ownerWaiver(waive, head);
    return v.ok ? v : { ...v, unrecorded: true };
  }
  return { ok: false, unrecorded: true, reason: `no review is on record for ${head}, nor for a commit it only merges the base into` };
}

/**
 * @param {object} input
 * @param {object[]} input.reviews        REST `pulls/<n>/reviews`.
 * @param {string} input.head             The PR's current head sha.
 * @param {string} [input.expectedHead]   The sha the caller cleared; a different head is refused.
 * @param {string[]} [input.headParents]  Parents of the head commit.
 * @param {boolean} [input.mergesOnlyBase] Every parent after the first is already on the base branch.
 * @param {object[]} [input.timeline]     REST issue timeline; with runs and pushes, says whether a review is pending.
 * @param {object[]} [input.runs]         REST `actions/runs` for the head sha.
 * @param {object[]} [input.pushes]       REST `activity` for the PR's head branch.
 * @param {number} [input.pr]             The PR's number.
 * @param {(reviewed: string) => ({ commits: {sha: string, subject: string, parents: string[], mergesOnlyBase: boolean}[], files: string[] } | null)} [input.rangeSince]
 *   Commits (newest first, first-parent) and changed files from a reviewed commit to the head; null if it is not an ancestor; may throw.
 * @param {{ reason?: string, sha?: string, admin?: boolean }} [input.waive] Owner waiver: valid only for `sha`, and only for an admin.
 * @returns {{ ok: boolean, waived?: boolean, ownerWaived?: boolean, waiverRefused?: boolean, fixOnly?: boolean, reviewed?: string, moved?: boolean, requested?: boolean, failed?: boolean, reason: string }} `requested` is absent when unknown; `failed` means Copilot's run for the head ended badly; `moved` means the head is not the one cleared.
 */
export function copilotReviewVerdict({ reviews, head, expectedHead, headParents = [], mergesOnlyBase = false, timeline, runs, pushes, pr, rangeSince, waive }) {
  const problem = headProblem(head, expectedHead);
  if (problem) return problem;
  const mine = standing(reviews);
  if (mine.some((r) => r.commit_id === head)) return { ok: true, reason: `Copilot reviewed ${head}` };

  // Waiver (decided 2026-12-01): a head that only merges main (update-branch)
  // is never re-reviewed. Accept it only when its first parent, the branch tip
  // before the merge, carries a Copilot review and every other parent is
  // already on the base branch.
  if (headParents.length > 1 && mergesOnlyBase && mine.some((r) => r.commit_id === headParents[0])) {
    return { ok: true, waived: true, reason: `${head} only merges main; Copilot reviewed ${headParents[0]}` };
  }

  // Fix-only (adu-factory#75): the one manual review stands, and only fix commits came after it.
  if (rangeSince) {
    const fixOnly = fixOnlySince(mine, head, rangeSince);
    if (fixOnly) return fixOnly;
  }

  if (waive) return ownerWaiver(waive, head);

  const why = rangeSince ? whyFixOnlyFailed(mine, head, rangeSince) : null;
  const more = why ? `; ${why}` : "";

  // No review of this head: say whether one is pending, not coming, or unknown.
  if (timeline) {
    const requested = outstandingRequest({ reviews, head, pr, timeline, runs, pushes });
    if (requested === false) {
      const failedRun = copilotRunsFor(runs, head, pr).own.find(runFailed);
      if (failedRun) {
        return { ok: false, requested, failed: true, reason: `Copilot's review run for head ${head} ended in ${failedRun.conclusion} and nothing newer is pending. Re-request once, then ask the owner; do not keep polling${more}` };
      }
      return { ok: false, requested, reason: `Copilot review never requested for head ${head}: no Copilot run for it and no unanswered request. Re-request once, then ask the owner; do not keep polling${more}` };
    }
    if (requested === undefined) {
      return { ok: false, reason: `cannot tell whether a Copilot review was requested for head ${head}: the timeline, push record and workflow runs do not settle it; keep waiting, then ask the owner${more}` };
    }
    return { ok: false, requested, reason: `Copilot review requested for head ${head} but not yet submitted; keep waiting${more}` };
  }

  if (mine.length === 0) return { ok: false, reason: `no Copilot review on the PR; head is ${head}${more}` };
  const seen = [...new Set(mine.map((r) => r.commit_id))].join(", ");
  return { ok: false, reason: `Copilot reviewed older commits (${seen}), not head ${head}${more}` };
}
