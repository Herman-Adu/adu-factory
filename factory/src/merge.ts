// `job merge`: the only code that merges. Deterministic, no model. It runs only with the approver's APPROVE
// and autoMerge on with a check marked as the tests, brings the branch up to date with the base, runs the pre-merge gate again (another job
// may have merged since the last pass), pushes the job's own branch, readies the PR and merges it through
// the GitHub API. Anything that goes wrong moves the job to needs-human with the reason, on the job and on
// the PR. It waits for the required checks first: they only start once the PR is ready. The git and GitHub
// calls are injected, so the whole join is testable with no network.
//
//   approve -> merging -> merged                    the path
//   approve|merging -> needs-human                  a conflict, a failing gate, or a refused merge
//   approve -> merged                               the PR was already merged: only record it
//
// One merge at a time per repository. A merge moves the base, so a second job that synced before it would be
// behind and refused. `factory/jobs/merge.lock` is held from before the sync to after the merge; a second job
// waits (bounded), then syncs against the base the first one left, and gates and checks that head.
import fs from "node:fs";
import path from "node:path";

import { attempt } from "./attempt.ts";
import type { MergeAnswer } from "../../scripts/worktree/merge-method.mjs";
import type { WorktreeInfo } from "./build-launch.ts";
import type { Clock } from "./clock.ts";
import { gateLockFile, gateReport, writeGateReport } from "./gate.ts";
import { acquireLock, releaseLock } from "./lock.ts";
import type { ChecksResult } from "./merge-checks.ts";
import type { Config, GateResult, Job, JobConfig, Stage } from "./schemas.ts";
import { autoMergeOff, recordGate, refusal, transition, verdictOf } from "./stages.ts";
import { jobId, readJob, writeJob } from "./store.ts";

export type SyncResult = { ok: true; head: string } | { ok: false; reason: string };

export interface MergeDeps extends Clock {
  /** The worktree for this issue on its own branch. Throws when it cannot be had. */
  worktree: (issue: number) => WorktreeInfo;
  /** Brings the branch up to date with the base. A conflict is `ok: false`, with the tree left as it was. */
  sync: (worktree: string, base: string) => SyncResult;
  /** The gate in its pre-merge phase, run in the worktree against the job's round. */
  gate: (worktree: string, round: number) => GateResult;
  /** Pushes the job's own branch. Never the base. Throws when the remote refuses. */
  push: (worktree: string, branch: string, base: string) => void;
  /** When the host merged the PR (its `merged_at`, ISO 8601), or null while it is not merged. */
  prMergedAt: (pr: number) => string | null;
  /** Takes the PR out of draft. False when it was ready already. */
  markReady: (pr: number) => boolean;
  /** Waits for the required checks on `sha` (bounded). `ok: false` carries why not. `fromDraft`: `markReady` has just readied the PR. */
  awaitChecks: (of: { pr: number; base: string; sha: string; fromDraft: boolean }) => ChecksResult;
  /** The longest `awaitChecks` takes. */
  checksMs: number;
  /** The repo's own answer for the PR with this head (engine.ts, `mergeMethodOf`), or null when only the config decides. Throws when it gives none. */
  mergeMethod: (head: string) => MergeAnswer | null;
  /** Merges through the API, only if the PR head is still `sha`. Throws when GitHub refuses. */
  mergePr: (pr: number, method: Config["mergeMethod"], sha: string) => void;
  postComment: (pr: number, body: string) => void;
  closeIssue: (issue: number) => void;
  /** Takes a label off the issue. A label the issue does not carry is not an error (`github.removeLabel`). */
  removeLabel: (issue: number, label: string) => void;
  /** Removes the job's worktree and branches once it is merged. Returns the problems, never throws. */
  cleanup: (issue: number) => string[];
  /** Blocks for `ms`. Injected so the wait for the repo-wide merge lock is testable with no waiting. */
  sleep: (ms: number) => void;
}

/** How long a job waits for another job's merge, and how often it looks: the wait for checks, and time for the sync and the gate. */
const MERGE_WORK_MS = 20 * 60_000;
export const MERGE_LOCK_POLL_MS = 5_000;

export type MergeResult =
  | {
      ok: true;
      stage: Stage;
      outcome: "merged" | "already-merged" | "needs-human";
      /** Why the job went to needs-human, or null. */
      reason: string | null;
      /** Whether the issue was closed: false when the close failed (it is then in `problems`) or the job did not merge. */
      closed: boolean;
      /** GitHub side effects that failed after the job was moved: for a person to finish by hand. */
      problems: string[];
    }
  | { ok: false; reason: string };

/** The refusal when `job merge` may not start, or null. Nothing is moved, spent or pushed for a refusal. */
export function mergeRefusal(job: Job, config: JobConfig): string | null {
  if (job.stage !== "approve" && job.stage !== "merging") return `the job is in ${job.stage}, not approve or merging`;
  if (verdictOf(job, "approver") !== "APPROVE") return "merge requires the approver's APPROVE";
  if (!config.autoMerge) {
    // Left in merging by a crash (a live merge holds the lock, so it never gets here). It may have no passing pre-merge
    // gate to reconcile on, so it goes through needs-human.
    const first = job.stage === "merging" ? `run \`job advance ${job.issue} needs-human\`, then ` : "";
    return `${autoMergeOff(config)}: ${first}a person merges ${job.pr === null ? "the PR" : `PR #${job.pr}`}, then \`job reconcile ${job.issue}\``;
  }
  if (job.pr === null) return "the job has no PR to merge";
  return null;
}

/**
 * What follows `merged`, on every path to it: close the issue (/implement never closes tickets, so the spine does:
 * that is what moves the frontier), take the queue label off it, remove the worktree. A failed step is a problem
 * for a person to finish; it never undoes the merge, and never stops the steps after it.
 */
function afterMerged(issue: number, config: Config, deps: Pick<MergeDeps, "closeIssue" | "removeLabel" | "cleanup">): { closed: boolean; problems: string[] } {
  const problems: string[] = [];
  const closed = attempt(problems, `could not close #${issue}`, () => deps.closeIssue(issue));
  attempt(problems, `could not remove the ${config.queueLabel} label from #${issue}`, () => deps.removeLabel(issue, config.queueLabel));
  problems.push(...deps.cleanup(issue));
  return { closed, problems };
}

export function runMerge(root: string, issue: number, config: JobConfig, deps: MergeDeps, now: Date): MergeResult {
  const jobDir = path.join(root, "factory/jobs", jobId(issue));
  if (!fs.existsSync(jobDir)) return { ok: false, reason: `no job folder ${jobDir}` };
  const lockFile = path.join(jobDir, "merge.lock");
  const held = acquireLock(lockFile, now);
  if (held !== null) return { ok: false, reason: held };
  const repoLock = path.join(root, "factory/jobs/merge.lock");
  let repoHeld = false;
  let gateLock: string | null = null;
  try {
    // Nothing is read or moved until this job has the repo's merge turn: its refusals and state are judged after the wait.
    const patience = deps.checksMs + MERGE_WORK_MS;
    let waited = 0;
    for (;;) {
      const busy = acquireLock(repoLock, now);
      if (busy === null) { repoHeld = true; break; }
      if (waited >= patience) return { ok: false, reason: `another job's merge still holds the repo merge lock after ${Math.round(waited / 60_000)} minutes: ${busy}` };
      deps.sleep(MERGE_LOCK_POLL_MS);
      waited += MERGE_LOCK_POLL_MS;
    }
    // Held to the end: a `bin/gate` run beside this merge would take the place of its gate's sandbox, and write its job over this one's.
    const gating = acquireLock(gateLockFile(jobDir), now);
    if (gating !== null) return { ok: false, reason: gating };
    gateLock = gateLockFile(jobDir);
    let job = readJob(root, jobId(issue));
    const refused = mergeRefusal(job, config);
    if (refused !== null) return { ok: false, reason: refused };
    const pr = job.pr as number;
    const problems: string[] = [];
    function toHuman(reason: string): MergeResult {
      job = transition(job, "needs-human", config, "merge", deps.clock(), { reason });
      writeJob(root, job);
      attempt(problems, `could not comment on PR #${pr}`, () => deps.postComment(pr, `The factory could not merge this PR: ${reason}\n\nFix it and merge it yourself, send it back with \`job feedback ${issue}\`, or end it with \`job reject ${issue}\`.`));
      return { ok: true, stage: job.stage, outcome: "needs-human", reason, closed: false, problems };
    }

    // Already merged on the host (a person got there first, or an earlier run died after the merge): only record it.
    let priorMergedAt: string | null;
    try { priorMergedAt = deps.prMergedAt(pr); } catch (e) { return { ok: false, reason: `could not ask GitHub whether PR #${pr} is merged: ${e instanceof Error ? e.message : String(e)}` }; }
    if (priorMergedAt !== null) {
      const recorded = job.stage === "approve" || (job.gate?.passed === true && job.gate.phase === "pre-merge" && job.gate.round === job.round);
      if (recorded) {
        job = transition(job, "merged", config, "merge", deps.clock(), { prMerged: true, mergedAt: priorMergedAt });
        writeJob(root, job);
        const after = afterMerged(issue, config, deps);
        problems.push(...after.problems);
        return { ok: true, stage: job.stage, outcome: "already-merged", reason: null, closed: after.closed, problems };
      }
      return toHuman(`PR #${pr} is already merged but no passing pre-merge gate was recorded for it; check it, then run \`job reconcile ${issue}\``);
    }

    if (job.stage === "approve") {
      const why = refusal(job, "merging", config);
      if (why !== null) return { ok: false, reason: why };
      job = transition(job, "merging", config, "merge", deps.clock());
      writeJob(root, job);
    }

    let wt: WorktreeInfo;
    try { wt = deps.worktree(issue); } catch (e) { return toHuman(`no worktree to merge from: ${e instanceof Error ? e.message : String(e)}`); }

    let synced: SyncResult;
    try { synced = deps.sync(wt.path, wt.base); } catch (e) { return toHuman(`could not bring the branch up to date with ${wt.base}: ${e instanceof Error ? e.message : String(e)}`); }
    if (!synced.ok) return toHuman(`the branch does not merge cleanly with ${wt.base}: ${synced.reason}`);

    // The gate judges the branch as it will land, after the sync. Its result is on the job before anything is pushed.
    let gate: GateResult;
    try { gate = deps.gate(wt.path, job.round); } catch (e) { return toHuman(`the pre-merge gate could not run: ${e instanceof Error ? e.message : String(e)}`); }
    job = recordGate(job, gate, deps.clock());
    writeJob(root, job);
    writeGateReport(jobDir, gate); // the next build reads it: job.gate is cleared by then
    if (!gate.passed) return toHuman(`the pre-merge gate failed.\n\n${gateReport(gate)}`);

    try { deps.push(wt.path, wt.branch, wt.base); } catch (e) { return toHuman(`could not push ${wt.branch}: ${e instanceof Error ? e.message : String(e)}`); }
    let fromDraft: boolean;
    try { fromDraft = deps.markReady(pr); } catch (e) { return toHuman(`could not mark PR #${pr} ready: ${e instanceof Error ? e.message : String(e)}`); }
    // CI that skips drafts starts only now that the PR is ready: merging before it reports is refused, and on red or missing it must not happen.
    let checks: ChecksResult;
    try { checks = deps.awaitChecks({ pr, base: wt.base, sha: synced.head, fromDraft }); } catch (e) { return toHuman(`could not wait for the required checks on PR #${pr}: ${e instanceof Error ? e.message : String(e)}`); }
    if (!checks.ok) return toHuman(`PR #${pr} was not merged: ${checks.reason}`);
    let method: Config["mergeMethod"];
    try { method = deps.mergeMethod(synced.head) ?? config.mergeMethod; } catch (e) { return toHuman(`could not tell how to merge PR #${pr}, so it was not merged: ${e instanceof Error ? e.message : String(e)}`); }
    try { deps.mergePr(pr, method, synced.head); } catch (e) { return toHuman(`GitHub refused the merge: ${e instanceof Error ? e.message : String(e)}`); }

    // `merged` only once the host says so, not when our request returned.
    let confirmedMergedAt: string | null = null;
    try { confirmedMergedAt = deps.prMergedAt(pr); } catch { /* unconfirmed: handled below */ }
    if (confirmedMergedAt === null) return toHuman(`the merge of PR #${pr} was requested but GitHub does not report it merged`);
    job = transition(job, "merged", config, "merge", deps.clock(), { prMerged: true, mergedAt: confirmedMergedAt });
    writeJob(root, job);
    const after = afterMerged(issue, config, deps);
    problems.push(...after.problems);
    return { ok: true, stage: job.stage, outcome: "merged", reason: null, closed: after.closed, problems };
  } finally {
    if (gateLock !== null) releaseLock(gateLock);
    if (repoHeld) fs.rmSync(repoLock, { force: true });
    fs.rmSync(lockFile, { force: true });
  }
}

/** The line `job merge` prints for a merged job: "closed" only when the close succeeded, as `job reconcile` does. */
export function mergeLine(issue: number, r: { stage: Stage; outcome: "merged" | "already-merged" | "needs-human"; closed: boolean }): string {
  return `${jobId(issue)}: ${r.stage}${r.outcome === "already-merged" ? " (the PR was already merged)" : ""}${r.closed ? `, #${issue} closed` : ""}`;
}

/** What `job reconcile` asks of the git host and the checkout. Injected so tests stub it. */
export type ReconcileDeps = Pick<MergeDeps, "prMergedAt" | "closeIssue" | "removeLabel" | "cleanup">;

/**
 * A person merged the PR: record `merged` at the host's `merged_at`, close the issue and take the queue label off it.
 * Idempotent: a job already `merged` (an earlier run died after the move) still gets the close, the label and the cleanup.
 * A failed side effect is a problem for a person to finish; it never undoes the merge.
 */
export function reconcileJob(root: string, issue: number, config: Config, deps: ReconcileDeps, now: Date): { closed: boolean; problems: string[] } {
  let job = readJob(root, jobId(issue));
  if (job.stage !== "merged") {
    const mergedAt = job.pr === null ? null : deps.prMergedAt(job.pr);
    job = transition(job, "merged", config, "reconcile", now, mergedAt === null ? {} : { prMerged: true, mergedAt });
    writeJob(root, job);
  }
  return afterMerged(issue, config, deps);
}
