// The rung block: the ONE place its template lives. Pure, no I/O: `worktree.mjs rungs <issue>`
// gathers live state and passes it here; stations paste the stdout verbatim.
// docs/agents/rungs.md holds the rules, not a copy of this format.

/**
 * @typedef {object} RungState
 * @property {number|string} issue
 * @property {string|null} worktree    Absolute path of the issue's worktree (where it was, once torn down), null if none.
 * @property {string} root             Canonical repo root.
 * @property {number} commitsAhead     Commits on the branch ahead of origin/<base>.
 * @property {{ verify: boolean, review: boolean }} gates  Which gates are on record for the branch as it stands (record.mjs).
 * @property {string} [verifyCommand]  How this repo runs its verify script. Default `npm run verify`.
 * @property {boolean} [dirty]      The worktree has uncommitted changes, which no record covers.
 * @property {boolean} [behindPr]   The PR head is not in the worktree, so no record here covers it; needs headSha.
 * @property {number|null} pr          PR number for the branch, null before make-pr.
 * @property {{ open: number, resolved: number }|null} threads  Review threads, null when no PR.
 * @property {boolean} prReviewed    A submitted review exists on the PR; no review yet means resolve is still waiting.
 * @property {"copilot"|"local"} [review]  The repo's review mode; `local` has no resolve rung. Default copilot.
 * @property {string|null} [headSha]  Full 40-char head sha of the PR, null when unknown; fills the waiver command.
 * @property {boolean} merged        The PR is merged, which settles every rung before finish-work.
 * @property {boolean} tornDown      The PR is merged and its worktree is gone.
 */

const threadNote = (open, resolved) => (open > 0 ? `(blocked: ${open} unresolved review thread${open === 1 ? "" : "s"})` : resolved === 0 ? "(no threads)" : `(${resolved} resolved)`);

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * What the owner pastes for finish-work, by where they paste it: in a terminal the plain command (and in
 * copilot mode the waiver form with the live head sha), in Claude Code the station. Each label has its
 * own line, so a whole command line copies clean.
 */
function finishLines(s, hasPr) {
  const root = /\s/.test(s.root) ? `"${s.root}"` : s.root;
  const cmds = [`cd ${root}; node scripts/worktree.mjs finish ${s.issue}`];
  if (s.review !== "local" && hasPr && !s.merged && FULL_SHA.test(s.headSha ?? "")) {
    cmds.push(`node scripts/worktree.mjs finish ${s.issue} --waive-review "<reason>" --head ${s.headSha}`);
  }
  return ["terminal:", ...cmds.map((c) => `  ${c}`), "Claude Code:", `  /finish-work ${s.issue}`];
}

/** What still has to happen before the head counts as cleared, as the commands that do it; null when nothing is missing. */
function missingEvidence({ dirty, behindPr, headSha, verifyCommand = "npm run verify", gates: { verify, review } }) {
  if (dirty) return "(uncommitted changes: commit them, then verify and review the new head)";
  if (behindPr) return `(the PR head ${headSha.slice(0, 7)} is not in the worktree: pull it, then verify and review the new head)`;
  const run = [];
  if (!verify) run.push(verifyCommand);
  if (!review) run.push("/code-review and any review skill CLAUDE.md names, then node scripts/worktree.mjs reviewed <head sha>");
  return run.length > 0 ? `(not recorded for the head: ${run.join("; ")})` : null;
}

/** @param {RungState} s */
export function renderRungs(s) {
  const wt = s.worktree ?? "<worktree path>";
  const hasPr = s.pr !== null && s.pr !== undefined;
  const pr = hasPr ? String(s.pr) : "<PR n>";
  const open = s.threads?.open ?? 0;
  const resolved = s.threads?.resolved ?? 0;

  // Without a PR there is nothing to say; once merged, only the thread count is left to report.
  const resolveNote = () => {
    if (!hasPr) return null;
    if (!s.merged && !s.prReviewed) return "(awaiting review)";
    if (s.threads === null) return s.merged ? null : "(review threads unreadable)";
    return threadNote(open, resolved);
  };

  // In copilot mode the resolve station and the Copilot gate own the head once there is a PR.
  // In local mode no later review comes, so the record has to match for as long as the PR is open.
  const missing = s.merged || (hasPr && s.review !== "local") ? null : missingEvidence(s);

  const rungs = [
    { name: "start-work", done: s.merged || s.worktree !== null, text: `start-work #${s.issue}` },
    { name: "implement", done: s.merged || (s.commitsAhead > 0 && missing === null), text: `implement #${s.issue} in ${wt}`, note: s.commitsAhead > 0 ? missing : null },
    {
      name: "make-pr",
      done: hasPr,
      text: `make-pr from ${wt}`,
      note: hasPr ? `(PR #${s.pr})` : "(#<PR n> = PR number, known after make-pr)",
    },
    // Local review mode: no Copilot review is coming, so there is no resolve station to hand to.
    ...(s.review === "local"
      ? []
      : [
          {
            name: "resolve-review-suggestions",
            done: s.merged || (hasPr && s.prReviewed && s.threads !== null && open === 0), // no review, or unknown threads, never tick
            text: `resolve-review-suggestions #${pr} in ${wt}`,
            note: resolveNote(),
          },
        ]),
    {
      name: "finish-work",
      done: s.tornDown,
      detail: finishLines(s, hasPr),
      text: `finish-work #${s.issue} — Run from the canonical root ${s.root}, waits for Verify, merges, and tears down the worktree`,
    },
  ];
  const next = rungs.find((r) => !r.done)?.name ?? "none";

  const lines = rungs.map((r) => {
    const mark = r.done ? "  ✔" : "";
    const note = r.note ? `  ${r.note}` : "";
    const detail = r.detail && !r.done ? r.detail.map((l) => `\n    ${l}`).join("") : "";
    return `${r.text}${mark}${note}${detail}`;
  });

  return [`Rungs for Issue ${s.issue}   ← next: ${next}`, "", ...lines].join("\n");
}
