// The rung block: the ONE place its template lives. Pure, no I/O: `worktree.mjs rungs <issue>`
// gathers live state and passes it here; stations paste the stdout verbatim.
// docs/agents/rungs.md holds the rules, not a copy of this format.

/**
 * @typedef {object} RungState
 * @property {number|string} issue
 * @property {string|null} worktree    Absolute path of the issue's worktree, null if none.
 * @property {string} root             Canonical repo root.
 * @property {number} commitsAhead     Commits on the branch ahead of origin/<base>.
 * @property {number|null} pr          PR number for the branch, null before make-pr.
 * @property {{ open: number, resolved: number }|null} threads  Review threads, null when no PR.
 * @property {boolean} reviewed      A submitted review exists on the PR; no review yet means resolve is still waiting.
 * @property {string|null} verifiedSha Sha recorded by a complete verify pass.
 * @property {string|null} head        Current head sha of the branch.
 */

/** @param {RungState} s */
export function renderRungs(s) {
  const wt = s.worktree ?? "<worktree path>";
  const hasPr = s.pr !== null && s.pr !== undefined;
  const pr = hasPr ? String(s.pr) : "<PR n>";
  const open = s.threads?.open ?? 0;
  const resolved = s.threads?.resolved ?? 0;

  const verified = Boolean(s.verifiedSha) && s.verifiedSha === s.head;
  const rungs = [
    { name: "start-work", done: s.worktree !== null, text: `start-work #${s.issue}` },
    { name: "implement", done: s.commitsAhead > 0, text: `implement #${s.issue} in ${wt}` },
    {
      name: "make-pr",
      done: hasPr,
      text: `make-pr from ${wt}`,
      note: hasPr ? `(PR #${s.pr})` : "(#<PR n> = PR number, known after make-pr)",
    },
    {
      name: "resolve-review-suggestions",
      done: hasPr && s.reviewed && s.threads !== null && open === 0, // no review, or unknown threads, never tick
      text: `resolve-review-suggestions #${pr} in ${wt}`,
      note: !hasPr ? null : !s.reviewed ? "(awaiting review)" : s.threads === null ? "(review threads unreadable)" : open > 0 ? `(blocked: ${open} unresolved review thread${open === 1 ? "" : "s"})` : resolved === 0 ? "(no threads)" : `(${resolved} resolved)`,
    },
    {
      name: "verify",
      done: verified,
      text: `verify ${wt}`,
      note: verified ? `(pass on ${String(s.verifiedSha).slice(0, 7)})` : s.verifiedSha ? "(stale: head moved since the last pass)" : null,
    },
  ];
  const next = rungs.find((r) => !r.done)?.name ?? "finish-work";

  const lines = rungs.map((r) => {
    const mark = r.done ? "  ✔" : "";
    const note = r.note ? `  ${r.note}` : "";
    return `${r.text}${mark}${note}`;
  });
  lines.push(`finish-work #${s.issue} — Run from the canonical root ${s.root}, waits for Verify, merges, and tears down the worktree`);

  return [`Rungs for Issue ${s.issue}   ← next: ${next}`, "", ...lines].join("\n");
}
