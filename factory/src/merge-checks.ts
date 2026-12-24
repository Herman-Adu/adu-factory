// The wait `job merge` does between readying the PR and asking GitHub to merge it. A PR is a draft until
// `markReady`, and CI that skips drafts starts only then, so right after it the required checks have not
// reported and `PUT /pulls/{n}/merge` refuses ("Required status check ... is expected"). This polls the verdict
// on the head until it passes, fails, or the cap is hit. What counts as a pass is the chain's own reader
// (scripts/worktree/checks.mjs), the one `finish` uses. Nothing here touches the network: the read, the sleep
// and the clock are injected, so the whole wait is testable with no waiting.
//
// Why a poll and not GitHub auto-merge: enabling auto-merge is GraphQL-only (`enablePullRequestAutoMerge`;
// REST has no endpoint), and the factory keeps GraphQL to the one call REST cannot make. v2's `job merge`
// calls `gh pr merge` straight after the gate and does not wait; ours waits, and fails closed.
import { checksReader, type ChecksVerdict, type GhReader } from "../../scripts/worktree/checks.mjs";
import { checksLimitMs, type ChainConfig } from "../../scripts/worktree/config.mjs";
import type { MergeDeps } from "./merge.ts";

/**
 * Blocks the thread for `ms`. The job CLI is synchronous end to end (git and gh run through execFileSync), so the
 * wait is too. `Atomics.wait` on a private SharedArrayBuffer is the Node idiom for a sync sleep: it parks the
 * thread without spinning (Node docs, Atomics.wait is permitted on the main thread, unlike in browsers).
 */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export type ChecksResult = { ok: true } | { ok: false; reason: string };

export interface ChecksDeps {
  /** The verdict on the head now. Throws when GitHub cannot be read. */
  read: () => ChecksVerdict;
  /**
   * Re-runs the cancelled required checks on the head. Called at most once per wait. Absent: a cancelled check fails.
   * Why: a newer run in the same concurrency group cancels the real run (#137); the code is not at fault.
   */
  rerun?: (contexts: string[]) => void;
  sleep: (ms: number) => void;
  now: () => number;
}

/**
 * The cap on the wait, unless worktree.config.json sets `checksTimeoutMinutes`. Set from measurement: the slowest
 * of the last 40 successful `CI` runs of this repo took 34s and the slowest `Conventions` run 21s (GitHub Actions
 * run history, 2026-12-16). Ten minutes is about seventeen times the slowest, which covers a queued runner
 * without letting a stuck job hold the lock for long.
 */
export const CHECKS_TIMEOUT_MS = 10 * 60 * 1000;
/** How often the checks are read: a third of the fastest run seen (9s), so a finished check is noticed quickly. */
export const CHECKS_INTERVAL_MS = 3000;

/** Reads that may fail in a row. One 502 in a long wait says nothing about the checks; this many is an outage or a refusal. */
export const MAX_FAILED_READS = 5;

export function waitForChecks(deps: ChecksDeps, timeoutMs = CHECKS_TIMEOUT_MS, intervalMs = CHECKS_INTERVAL_MS): ChecksResult {
  const deadline = deps.now() + timeoutMs;
  let rerunDone = false;
  let failedReads = 0;
  for (;;) {
    let v: ChecksVerdict;
    try {
      v = deps.read();
      failedReads = 0;
    } catch (e) {
      failedReads += 1;
      if (failedReads >= MAX_FAILED_READS || deps.now() >= deadline) return { ok: false, reason: `could not read the checks: ${e instanceof Error ? e.message : String(e)}` };
      deps.sleep(intervalMs);
      continue;
    }
    if (v.state === "ok") return { ok: true };
    if (v.state === "fail" || (v.state === "cancelled" && deps.rerun === undefined)) return { ok: false, reason: `the required checks did not pass: ${v.reason}` };
    if (v.state === "cancelled" && !rerunDone) {
      rerunDone = true;
      try { deps.rerun?.(v.names); } catch (e) { return { ok: false, reason: `could not re-run the cancelled check: ${e instanceof Error ? e.message : String(e)}` }; }
    }
    // After the one re-run a cancelled read may be the old attempt, so it waits like a pending check until the cap.
    if (deps.now() >= deadline) {
      return { ok: false, reason: `the required checks did not pass within ${Math.round(timeoutMs / 1000)}s (${v.state === "cancelled" ? "after one re-run: " : ""}${v.reason})` };
    }
    deps.sleep(intervalMs);
  }
}

/** The wait as `job merge` takes it: the repo's config and `gh` in, the two `MergeDeps` that wait for checks out. */
export function checksWait({ gh, repo, chain, rerun, sleep, now }: {
  gh: GhReader;
  repo: string;
  chain: Pick<ChainConfig, "requiredChecks" | "checksTimeoutMinutes">;
  /** Re-runs these cancelled checks on the sha. */
  rerun: (sha: string, contexts: string[]) => void;
  sleep: (ms: number) => void;
  now: () => number;
}): Pick<MergeDeps, "checksMs" | "awaitChecks"> {
  const checksMs = checksLimitMs(chain, CHECKS_TIMEOUT_MS);
  return {
    checksMs,
    awaitChecks: ({ pr, base, sha, fromDraft }) => {
      const read = checksReader(gh, { base, named: chain.requiredChecks, pr, fromDraft, repo, now });
      return waitForChecks({ read: () => read(sha), rerun: (contexts) => rerun(sha, contexts), sleep, now }, checksMs);
    },
  };
}
