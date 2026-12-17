// The wait `job merge` does between readying the PR and asking GitHub to merge it. A PR is a draft until
// `markReady`, and `verify` does not run on a draft, so right after `markReady` the required checks have not
// reported and `PUT /pulls/{n}/merge` refuses ("Required status check ... is expected"). This polls the head
// sha's required checks until they all pass, one fails, or the cap is hit. Nothing here touches the network:
// the reads, the sleep and the clock are injected, so the whole wait is testable with no waiting.
//
// Why a poll and not GitHub auto-merge: enabling auto-merge is GraphQL-only (`enablePullRequestAutoMerge`;
// REST has no endpoint), and the factory keeps GraphQL to the one call REST cannot make. v2's `job merge`
// calls `gh pr merge` straight after the gate and does not wait; ours waits, and fails closed.

/**
 * Blocks the thread for `ms`. The job CLI is synchronous end to end (git and gh run through execFileSync), so the
 * wait is too. `Atomics.wait` on a private SharedArrayBuffer is the Node idiom for a sync sleep: it parks the
 * thread without spinning (Node docs, Atomics.wait is permitted on the main thread, unlike in browsers).
 */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export type CheckState = "pending" | "pass" | "fail" | "cancelled";

export type ChecksResult = { ok: true } | { ok: false; reason: string };

export interface ChecksDeps {
  /** The check contexts the base branch's rules require. Throws when they cannot be read. */
  required: () => string[];
  /** The state of each check GitHub has for the head sha, by context. A check that has not reported is absent. */
  states: () => Record<string, CheckState>;
  /**
   * Re-runs the cancelled required checks on the head. Called at most once per wait. Absent: a cancelled check fails.
   * Why: a newer run in the same concurrency group cancels the real run (#137); the code is not at fault.
   */
  rerun?: (contexts: string[]) => void;
  sleep: (ms: number) => void;
  now: () => number;
}

/**
 * The cap on the wait. Set from measurement: the slowest of the last 40 successful `CI` runs of this repo took
 * 34s and the slowest `Conventions` run 21s (GitHub Actions run history, 2026-12-16). Ten minutes is about
 * seventeen times the slowest, which covers a queued runner without letting a stuck job hold the lock for long.
 */
export const CHECKS_TIMEOUT_MS = 10 * 60 * 1000;
/** How often the checks are read: a third of the fastest run seen (9s), so a finished check is noticed quickly. */
export const CHECKS_INTERVAL_MS = 3000;

export function waitForChecks(deps: ChecksDeps, timeoutMs = CHECKS_TIMEOUT_MS, intervalMs = CHECKS_INTERVAL_MS): ChecksResult {
  let required: string[];
  try { required = deps.required(); } catch (e) { return { ok: false, reason: `could not read the required checks: ${e instanceof Error ? e.message : String(e)}` }; }
  if (required.length === 0) return { ok: true };

  const deadline = deps.now() + timeoutMs;
  let rerunDone = false;
  for (;;) {
    let states: Record<string, CheckState>;
    try { states = deps.states(); } catch (e) { return { ok: false, reason: `could not read the checks: ${e instanceof Error ? e.message : String(e)}` }; }
    const failed = required.filter((c) => states[c] === "fail");
    if (failed.length > 0) return { ok: false, reason: `required check${failed.length > 1 ? "s" : ""} failed: ${failed.join(", ")}` };
    const cancelled = required.filter((c) => states[c] === "cancelled");
    if (cancelled.length > 0 && !rerunDone) {
      if (deps.rerun === undefined) return { ok: false, reason: `required check${cancelled.length > 1 ? "s" : ""} cancelled: ${cancelled.join(", ")}` };
      rerunDone = true;
      try { deps.rerun(cancelled); } catch (e) { return { ok: false, reason: `could not re-run the cancelled check: ${e instanceof Error ? e.message : String(e)}` }; }
    }
    // After the one re-run a cancelled read may be the old attempt, so it waits like a pending check until the cap.
    const waiting = required.filter((c) => states[c] !== "pass");
    if (waiting.length === 0) return { ok: true };
    if (deps.now() >= deadline) {
      const never = waiting.filter((c) => states[c] === undefined);
      const running = waiting.filter((c) => states[c] === "pending");
      const again = waiting.filter((c) => states[c] === "cancelled");
      const parts = [
        again.length > 0 ? `cancelled again after one re-run: ${again.join(", ")}` : "",
        never.length > 0 ? `never reported: ${never.join(", ")}` : "",
        running.length > 0 ? `still running: ${running.join(", ")}` : "",
      ].filter((p) => p !== "");
      return { ok: false, reason: `the required checks did not pass within ${Math.round(timeoutMs / 1000)}s (${parts.join("; ")})` };
    }
    deps.sleep(intervalMs);
  }
}
