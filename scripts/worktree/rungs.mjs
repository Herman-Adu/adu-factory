// The rung block: the ONE place its template lives. Pure, no I/O: `worktree.mjs rungs <issue>`
// gathers live state and passes it here; stations paste the stdout verbatim.
// docs/agents/rungs.md holds the rules, not a copy of this format.

import { NO_DIFF_LABEL } from "./lib.mjs";

/**
 * @typedef {object} RungState
 * @property {number|string} issue
 * @property {string|null} worktree    Absolute path of the issue's worktree (where it was, once torn down), null if none.
 * @property {string} root             Canonical repo root.
 * @property {number} commitsAhead     Commits on the branch ahead of origin/<base>.
 * @property {{ verify: boolean, review: boolean }} gates  Which gates are on record for the branch as it stands (record.mjs).
 * @property {string} [verifyCommand]  How this repo runs its verify script. Default `npm run verify`.
 * @property {boolean} [dirty]      The worktree has uncommitted changes, which no record covers.
 * @property {string|null} [appMissing]  What still has to be started for the app the branch changed, and why (app-check.mjs); null when it does not.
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
function missingEvidence({ dirty, behindPr, headSha, appMissing = null, verifyCommand = "npm run verify", gates: { verify, review } }) {
  if (dirty) return "(uncommitted changes: commit them, then verify and review the new head)";
  if (behindPr) return `(the PR head ${headSha.slice(0, 7)} is not in the worktree: pull it, then verify and review the new head)`;
  const run = [];
  if (!verify) run.push(verifyCommand);
  if (!review) run.push("/code-review and any review skill CLAUDE.md names, then node scripts/worktree.mjs reviewed <head sha>");
  // The app first: what is found on the page is fixed in a commit, and that voids the other two.
  const missing = [...(appMissing === null ? [] : [appMissing]), ...(run.length > 0 ? [`not recorded for the head: ${run.join("; ")}`] : [])];
  return missing.length > 0 ? `(${missing.join(". ")})` : null;
}

/** The block: the header names the first unticked rung, and a rung's detail lines go once it is ticked. */
function block(issue, rungs) {
  const next = rungs.find((r) => !r.done)?.name ?? "none";
  const lines = rungs.map((r) => {
    const mark = r.done ? "  ✔" : "";
    const note = r.note ? `  ${r.note}` : "";
    const detail = r.detail && !r.done ? r.detail.map((l) => `\n    ${l}`).join("") : "";
    return `${r.text}${mark}${note}${detail}`;
  });
  return [`Rungs for Issue ${issue}   ← next: ${next}`, "", ...lines].join("\n");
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
  return block(s.issue, rungs);
}

/** One line per branch the ticket should not have, then what to do about them; nothing when there are none. */
function branchNotes(branches, base) {
  if (!branches.length) return [];
  const held = (ahead) => (ahead === null ? `commits that could not be counted against origin/${base} (git fetch origin, then print this again)` : `${ahead} commit${ahead === 1 ? "" : "s"} not on origin/${base}`);
  return [
    "",
    ...branches.map((b) => `note: ${b.name} has ${held(b.ahead)}${b.worktree ? `, in ${b.worktree}` : ""}`),
    `      take the \`${NO_DIFF_LABEL}\` label off for the usual rungs, or remove what is not needed`,
  ];
}

/**
 * The block for a ticket labelled `no-diff`. Nothing records that the work is done except the closed
 * issue, so the last two rungs are ticked together. The command that closes it names `repo` (owner/name)
 * outright: with gh's {owner}/{repo} it would close the same number in whatever repo it is pasted in.
 * @param {{ issue: number|string, repo: string, base: string, claimedBy: string[], closed: boolean,
 *   branches: { name: string, ahead: number|null, worktree: string|null }[] }} s  `branches`: the ones the issue has all the same; `ahead` is null when it could not be counted.
 */
export function renderNoDiffRungs(s) {
  const rungs = [
    { name: "start-work", done: s.closed || s.claimedBy.length > 0, text: `start-work #${s.issue}`, note: s.claimedBy.length > 0 ? `(claimed by ${s.claimedBy.join(", ")})` : null },
    { name: "work", done: s.closed, text: `work #${s.issue} — labelled \`${NO_DIFF_LABEL}\`: no worktree and no PR, the result goes on the issue as a comment` },
    {
      name: "close",
      done: s.closed,
      text: `close #${s.issue} — once the result is on the issue`,
      detail: ["terminal:", `  gh api --silent -X PATCH "repos/${s.repo}/issues/${s.issue}" -f state=closed -f state_reason=completed`],
    },
  ];
  return [block(s.issue, rungs), ...branchNotes(s.branches, s.base)].join("\n");
}
