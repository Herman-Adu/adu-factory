// One live review round: run every routed reviewer that has not yet spoken this round, in parallel, wait for
// all of them, record each verdict and its cost, write round-<n>/review-<lens>.md, and then let the stage
// rules pick the next stage. Process spawning and git are injected, so the whole join is testable with stub
// reviewers and no model. Fail closed: a reviewer whose run is not accepted records nothing and the job
// stays in review, so a run again asks only the ones still missing.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadProjectAgents } from "./addenda.ts";
import type { Agent } from "./agents.ts";
import { BUILD_FILE } from "./build.ts";
import type { WorktreeInfo } from "./build-launch.ts";
import type { Clock } from "./clock.ts";
import { personFeedback } from "./human.ts";
import { INPUT_FILE, saveRawResult } from "./intake-result.ts";
import { agentsJson, lastResult } from "./intake-launch.ts";
import { launchAgent } from "./launch.ts";
import { acquireLock } from "./lock.ts";
import { DIFF_FILE, acceptReview, decideReview, earlierFile, earlierFindings, lensOf, nextAfterReview, renderEarlier, renderReview, reviewDir, reviewFile, type EarlierFinding } from "./review.ts";
import { reviewArgs, reviewPrompt } from "./review-launch.ts";
import type { BranchDiff } from "./review-observe.ts";
import { chooseReviewers, reviewersOf } from "./route.ts";
import type { Config, Job, Risk, Stage, Verdict } from "./schemas.ts";
import { recordVerdict, transition, verdictOf } from "./stages.ts";
import { jobId, readJob, writeJob } from "./store.ts";

export interface ReviewRunDeps extends Clock {
  readVersion: () => string | null;
  /** The worktree for this issue on its own branch. Throws when it cannot be had. */
  worktree: (issue: number) => WorktreeInfo;
  /** What the branch changed against its base. Throws when git cannot say. */
  diff: (worktree: string, base: string) => BranchDiff;
  /** Runs `claude` in `cwd` with the prompt on stdin; its stdout, or null when it could not run or timed out. */
  runClaude: (args: string[], prompt: string, cwd: string) => Promise<string | null>;
}

export interface ReviewOutcome {
  agent: string;
  verdict: Verdict;
  costUsd: number | null;
}

export type ReviewRunResult =
  | {
      ok: true;
      /** Reviewers that spoke in this run. */
      reviews: ReviewOutcome[];
      /** Reviewers whose run was not accepted, and why: they stay missing. */
      failed: { agent: string; reason: string }[];
      /** What the diff added to the job in this run: surfaces its labels lack, and the risk they raised it to. */
      added: { surfaces: string[]; risk: { from: Risk; to: Risk } | null };
      stage: Stage;
    }
  | { ok: false; reason: string };

/** Another process moved the job or gave a verdict since `seen` was read. */
const movedSince = (seen: Job, now: Job): boolean =>
  now.stage !== seen.stage || now.round !== seen.round || now.verdicts.length !== seen.verdicts.length;

export async function runReviews(root: string, issue: number, config: Config, deps: ReviewRunDeps, now: Date): Promise<ReviewRunResult> {
  const jobDir = path.join(root, "factory/jobs", jobId(issue));
  if (!fs.existsSync(jobDir)) return { ok: false, reason: `no job folder ${jobDir}` };
  const lockFile = path.join(jobDir, "review.lock");
  // One review run per job at a time. Exclusive create; a crash leaves it behind and the next run takes it over once its owner is gone (src/lock.ts).
  const held = acquireLock(lockFile, now);
  if (held !== null) return { ok: false, reason: held };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "review-run-"));
  try {
    const found = readJob(root, jobId(issue));
    if (found.stage !== "review") return { ok: false, reason: `the job is in ${found.stage}, not review` };
    if (found.risk === null) return { ok: false, reason: "the job has no risk: intake sets it" };
    const inputFile = path.join(jobDir, INPUT_FILE);
    if (!fs.existsSync(inputFile)) return { ok: false, reason: `${inputFile} is missing: the ticket the reviewers read is written by the intake run` };

    let wt: WorktreeInfo;
    try { wt = deps.worktree(issue); } catch (e) { return { ok: false, reason: `no worktree: ${e instanceof Error ? e.message : String(e)}` }; }
    let diff: BranchDiff;
    try { diff = deps.diff(wt.path, wt.base); } catch (e) { return { ok: false, reason: `no diff: ${e instanceof Error ? e.message : String(e)}` }; }
    if (diff.patch.trim() === "") return { ok: false, reason: `the branch has no diff against ${wt.base}: there is nothing to review` };

    // The diff has its say here, once: everything after this goes by the job as chosen, never by the labels alone.
    const launched = chooseReviewers(found, found.risk, diff.files, config);
    const risk = launched.risk as Risk;

    // Every routed reviewer must exist before any money is spent: a missing one is a refusal, never a skip.
    const routed = reviewersOf(launched, config) as string[];
    const known = loadProjectAgents(root);
    const agents = new Map<string, Agent>();
    const missing: string[] = [];
    for (const name of routed) {
      const a = known.find((k) => k.name === name && k.role === "reviewer");
      if (a === undefined) missing.push(name);
      else agents.set(name, a);
    }
    if (missing.length > 0) return { ok: false, reason: `no reviewer agent in factory/agents for: ${missing.join(", ")}` };

    const todo = routed.filter((name) => verdictOf(launched, name) === null);
    if (todo.length === 0) return { ok: false, reason: "every routed reviewer already has a verdict this round" };

    // What each one must settle from its own earlier rounds, read from the job folder. Unreadable is a refusal: a finding must not be lost silently.
    const earlier = new Map<string, EarlierFinding[]>();
    for (const name of todo) {
      try {
        earlier.set(name, earlierFindings(launched, name, (file) => JSON.parse(fs.readFileSync(path.join(jobDir, file), "utf8")) as unknown));
      } catch (e) { return { ok: false, reason: `cannot read an earlier review of ${name}: ${e instanceof Error ? e.message : String(e)}` }; }
    }

    // The version gate is checked once for the whole round: it decides whether any reviewer may start.
    const gate = launchAgent({ readVersion: deps.readVersion, spawn: () => ({ exitCode: 0 }) });
    if (!gate.launched) return { ok: false, reason: gate.message };

    // On record before any of them runs, so every reader sees who this round waits for. Making the worktree can take
    // minutes: a job that moved meanwhile is not written over.
    if (movedSince(found, readJob(root, jobId(issue)))) return { ok: false, reason: "the job changed while its worktree was made; nothing was launched" };
    writeJob(root, launched);

    const roundDir = path.join(jobDir, reviewDir(launched.round));
    fs.mkdirSync(roundDir, { recursive: true });
    const diffFile = path.join(roundDir, DIFF_FILE);
    fs.writeFileSync(diffFile, diff.patch);
    const buildFile = path.join(jobDir, BUILD_FILE);
    const shared = {
      issue, round: launched.round, risk, surfaces: launched.surfaces, worktree: wt.path, branch: wt.branch, base: wt.base,
      inputFile, diffFile, buildFile: fs.existsSync(buildFile) ? buildFile : null,
      feedback: personFeedback(jobDir),
    };

    const runs = await Promise.all(todo.map(async (name) => {
      const agent = agents.get(name) as Agent;
      const agentsFile = path.join(work, `${name}.agents.json`);
      fs.writeFileSync(agentsFile, agentsJson(agent, config, risk));
      const open = earlier.get(name) as EarlierFinding[];
      const openFile = path.join(jobDir, earlierFile(launched.round, name));
      if (open.length > 0) fs.writeFileSync(openFile, renderEarlier(open));
      const last = launched.verdicts.findLast((v) => v.agent === name && v.round < launched.round && v.raw !== undefined);
      const prompt = reviewPrompt({
        ...shared,
        previousReview: last === undefined ? null : path.join(jobDir, reviewFile(last.round, name)),
        earlier: open.length === 0 ? null : { file: openFile, count: open.length },
      });
      const stdout = await deps.runClaude(reviewArgs({ agent, agentsFile, jobDir, earlierCount: open.length }), prompt, wt.path);
      return { name, run: stdout === null ? { unreadable: "claude did not run to completion (spawn failure or timeout)" } : lastResult(stdout) };
    }));

    // Read the job only now: another process may have moved it while the reviewers ran.
    let job: Job = readJob(root, jobId(issue));
    if (movedSince(launched, job)) {
      for (const r of runs) saveRawResult(jobDir, r.run, `review-${lensOf(r.name)}`); // the money was spent: keep the evidence
      return { ok: false, reason: "the job changed while the reviewers ran; these results are for an older state and were not recorded" };
    }

    const at = deps.clock();
    const reviews: ReviewOutcome[] = [];
    const failed: { agent: string; reason: string }[] = [];
    for (const { name, run } of runs) {
      const rawFile = path.basename(saveRawResult(jobDir, run, `review-${lensOf(name)}`));
      const open = earlier.get(name) as EarlierFinding[];
      const accepted = acceptReview(run, open.length);
      if (!accepted.ok) { failed.push({ agent: name, reason: accepted.reason }); continue; }
      const { verdict, override } = decideReview(accepted.review, open);
      const cost = (run as Record<string, unknown>)["total_cost_usd"];
      const costUsd = typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
      job = recordVerdict(job, name, verdict, at, undefined, costUsd);
      job = { ...job, verdicts: job.verdicts.map((v, i, all) => (i === all.length - 1 ? { ...v, raw: rawFile } : v)) };
      fs.writeFileSync(path.join(jobDir, reviewFile(job.round, name)), renderReview(name, accepted.review, verdict, override, open));
      reviews.push({ agent: name, verdict, costUsd: costUsd ?? null });
    }

    // The existing rules decide, and only once every routed reviewer has spoken.
    const to = nextAfterReview(job, config);
    if (to !== null) job = transition(job, to, config, "review-run", at);
    writeJob(root, job);
    const added = {
      surfaces: launched.surfaces.filter((s) => !found.surfaces.includes(s)),
      risk: risk === found.risk ? null : { from: found.risk, to: risk },
    };
    return { ok: true, reviews, failed, added, stage: job.stage };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(lockFile, { force: true });
  }
}
