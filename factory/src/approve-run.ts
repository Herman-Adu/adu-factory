// One live approval: read what the round produced, launch the approver, accept or refuse its answer,
// record the verdict and cost, write decision.md, and let the stage rules decide the move. Process
// spawning, git and GitHub are injected, so the whole join is testable with a stub approver and no model.
// Fail closed: a run that is not accepted records nothing and leaves the job in approve.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadProjectAgents } from "./addenda.ts";
import { acceptApproval, decideApproval, decisionFile, escalationComment, renderDecision } from "./approve.ts";
import { approveArgs, approvePrompt } from "./approve-launch.ts";
import { attempt } from "./attempt.ts";
import { BUILD_FILE } from "./build.ts";
import type { WorktreeInfo } from "./build-launch.ts";
import type { Clock } from "./clock.ts";
import { gateReport } from "./gate.ts";
import { personFeedback } from "./human.ts";
import { agentsJson, lastResult } from "./intake-launch.ts";
import { INPUT_FILE, saveRawResult } from "./intake-result.ts";
import { launchAgent } from "./launch.ts";
import { acquireLock } from "./lock.ts";
import { DIFF_FILE, reviewDir, reviewFile } from "./review.ts";
import { reviewersOf } from "./route.ts";
import type { Job, JobConfig, Stage, Verdict } from "./schemas.ts";
import { recordVerdict, transition, verdictOf } from "./stages.ts";
import { jobId, readJob, writeJob } from "./store.ts";

export interface ApproveRunDeps extends Clock {
  readVersion: () => string | null;
  /** The worktree for this issue on its own branch. Throws when it cannot be had. */
  worktree: (issue: number) => WorktreeInfo;
  /** Runs `claude` in `cwd` with the prompt on stdin; its stdout, or null when it could not run or timed out. */
  runClaude: (args: string[], prompt: string, cwd: string) => string | null;
  /** Takes the PR out of draft. Throws when GitHub refuses. */
  markReady: (pr: number) => void;
  /** Comments on the PR. Throws when GitHub refuses. */
  postComment: (pr: number, body: string) => void;
}

export type ApproveRunResult =
  | {
      ok: true;
      verdict: Verdict;
      stage: Stage;
      costUsd: number | null;
      /** GitHub side effects that failed after the verdict was recorded: for a person to finish by hand. */
      problems: string[];
    }
  | { ok: false; reason: string };

export function runApprover(root: string, issue: number, config: JobConfig, deps: ApproveRunDeps, now: Date): ApproveRunResult {
  const agent = loadProjectAgents(root).find((a) => a.name === "approver" && a.role === "approver");
  if (!agent) return { ok: false, reason: "no approver agent in factory/agents" };
  const jobDir = path.join(root, "factory/jobs", jobId(issue));
  if (!fs.existsSync(jobDir)) return { ok: false, reason: `no job folder ${jobDir}` };
  const lockFile = path.join(jobDir, "approve.lock");
  // One approval at a time per job. A crash leaves the lock behind and the next run takes it over once its owner is gone (src/lock.ts).
  const held = acquireLock(lockFile, now);
  if (held !== null) return { ok: false, reason: held };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "approve-run-"));
  try {
    const launched = readJob(root, jobId(issue));
    if (launched.stage !== "approve") return { ok: false, reason: `the job is in ${launched.stage}, not approve` };
    if (launched.risk === null) return { ok: false, reason: "the job has no risk: intake sets it" };
    const risk = launched.risk;
    if (verdictOf(launched, "approver") !== null) return { ok: false, reason: "the approver already gave a verdict this round" };
    const g = launched.gate;
    if (g === null || !g.passed || g.round !== launched.round || g.phase !== "pre-review") {
      return { ok: false, reason: "there is no passing gate result for this round to read" };
    }
    const inputFile = path.join(jobDir, INPUT_FILE);
    if (!fs.existsSync(inputFile)) return { ok: false, reason: `${inputFile} is missing: the ticket the approver reads is written by the intake run` };

    // Every routed lens must have a review on disk: the approver reads all of them, never a subset.
    const reviewers = reviewersOf(launched, config);
    if (reviewers === null) return { ok: false, reason: "no reviewers are known for this round" };
    const reviewFiles = reviewers.map((r) => path.join(jobDir, reviewFile(launched.round, r)));
    const absent = reviewFiles.filter((f) => !fs.existsSync(f));
    if (absent.length > 0) return { ok: false, reason: `missing review files: ${absent.map((f) => path.relative(jobDir, f).replaceAll("\\", "/")).join(", ")}` };

    // The approver judges the always-escalate list on what changed, so without the diff it cannot decide.
    const diffFile = path.join(jobDir, reviewDir(launched.round), DIFF_FILE);
    if (!fs.existsSync(diffFile)) return { ok: false, reason: `missing ${reviewDir(launched.round)}/${DIFF_FILE}: the review run writes the diff the approver reads` };

    let wt: WorktreeInfo;
    try { wt = deps.worktree(issue); } catch (e) { return { ok: false, reason: `no worktree: ${e instanceof Error ? e.message : String(e)}` }; }

    const roundDir = path.join(jobDir, reviewDir(launched.round));
    fs.mkdirSync(roundDir, { recursive: true });
    const gateFile = path.join(roundDir, "gate.md");
    fs.writeFileSync(gateFile, gateReport(g));
    const buildFile = path.join(jobDir, BUILD_FILE);
    const agentsFile = path.join(work, "agents.json");
    fs.writeFileSync(agentsFile, agentsJson(agent, config, risk));
    const prompt = approvePrompt({
      issue, round: launched.round, risk, surfaces: launched.surfaces, worktree: wt.path, branch: wt.branch, base: wt.base,
      inputFile, gateFile, diffFile, buildFile: fs.existsSync(buildFile) ? buildFile : null, reviewFiles, feedback: personFeedback(jobDir),
    });

    let stdout: string | null = null;
    const launch = launchAgent({ readVersion: deps.readVersion, spawn: () => { stdout = deps.runClaude(approveArgs({ agent, agentsFile, jobDir }), prompt, wt.path); return { exitCode: 0 }; } });
    if (!launch.launched) return { ok: false, reason: launch.message };

    const run = stdout === null ? { unreadable: "claude did not run to completion (spawn failure or timeout)" } : lastResult(stdout);
    const rawFile = path.basename(saveRawResult(jobDir, run, "approve"));
    const accepted = acceptApproval(run);
    if (!accepted.ok) return { ok: false, reason: accepted.reason };

    // Read the job only now: another process may have moved it while the approver ran.
    let job: Job = readJob(root, jobId(issue));
    if (job.stage !== "approve" || job.round !== launched.round || job.verdicts.length !== launched.verdicts.length) {
      return { ok: false, reason: "the job changed while the approver ran; this result is for an older state and was not recorded" };
    }

    const at = deps.clock();
    const decision = decideApproval(accepted.approval);
    const cost = (run as Record<string, unknown>)["total_cost_usd"];
    const costUsd = typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
    job = recordVerdict(job, "approver", decision.verdict, at, undefined, costUsd);
    job = { ...job, verdicts: job.verdicts.map((v, i, all) => (i === all.length - 1 ? { ...v, raw: rawFile } : v)) };
    fs.writeFileSync(path.join(jobDir, decisionFile(job.round)), renderDecision(accepted.approval, decision));
    if (decision.verdict === "ESCALATE") job = transition(job, "needs-human", config, "approver", at);
    // The verdict is on disk before GitHub is told: a failed call cannot lose it.
    writeJob(root, job);

    // An ESCALATE hands the PR to a person. So does an APPROVE with autoMerge off: it is left ready for them to merge.
    // With autoMerge on, `job merge` readies it itself, after the gate has run once more.
    const problems: string[] = [];
    const pr = job.pr;
    if (pr === null) {
      if (decision.verdict === "ESCALATE" || !config.autoMerge) problems.push("the job has no PR to mark ready or comment on");
    } else {
      if (decision.verdict === "ESCALATE" || !config.autoMerge) attempt(problems, `could not mark PR #${pr} ready`, () => deps.markReady(pr));
      if (decision.verdict === "ESCALATE") attempt(problems, `could not comment on PR #${pr}`, () => deps.postComment(pr, escalationComment(decision, issue)));
    }
    return { ok: true, verdict: decision.verdict, stage: job.stage, costUsd: costUsd ?? null, problems };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(lockFile, { force: true });
  }
}
