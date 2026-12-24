// Merge gate: have the required checks passed on the head about to merge? Pure, no I/O.
// finish-work calls `worktree.mjs checks <sha>`. The `verify` job skips drafts and GitHub
// counts a skipped job as satisfying a required check, so this asks for `success` itself.

export const REQUIRED_CHECKS = ["verify", "conventions"];

/**
 * One check, judged by its newest run. A skipped row (how a draft reports) never hides a real run, whatever
 * its id: a PR marked ready seconds after it opened can get its draft row last. `toCheckStates`
 * (factory/src/github.ts) picks the row the same way; the template's merge-checks.test.ts holds the two together.
 */
function judge(name, runs) {
  const rows = runs.filter((r) => r?.name === name);
  const real = rows.filter((r) => r.conclusion !== "skipped");
  const deciding = (real.length > 0 ? real : rows).sort((a, b) => b.id - a.id)[0];
  if (!deciding) return { state: "wait", reason: `no ${name} run yet` };
  if (deciding.status !== "completed") return { state: "wait", reason: `${name} is ${deciding.status}` };
  if (deciding.conclusion === "skipped") return { state: "wait", reason: `${name} was skipped, which is not a pass; the run for a ready PR has not appeared` };
  if (deciding.conclusion !== "success") return { state: "fail", reason: `${name} concluded ${deciding.conclusion}` };
  return { state: "ok", reason: `${name} passed` };
}

/**
 * @param {object[]} allRuns REST `commits/<sha>/check-runs`, every page.
 * @param {number} [afterId] ignore verify runs up to this id: the ones that existed before a ready transition
 * @returns {{ state: "ok"|"wait"|"fail", reason: string }}
 */
export function checksVerdict(allRuns, afterId = 0) {
  // Only verify reruns on ready_for_review; conventions runs on opened/edited/synchronize, so its
  // earlier success still stands for the same head.
  const runs = allRuns.filter((r) => r?.name !== "verify" || !(r.id <= afterId));
  const judged = REQUIRED_CHECKS.map((name) => judge(name, runs));
  const state = ["fail", "wait", "ok"].find((s) => judged.some((j) => j.state === s));
  return { state, reason: judged.filter((j) => j.state === state).map((j) => j.reason).join("; ") };
}
