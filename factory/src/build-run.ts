// One live build run: make the worktree, launch the builder, accept or refuse its result, read
// build.md, record the verdict and cost, and move the job only if the spine's rules allow it.
// Process spawning, git and GitHub are injected, so the whole join is testable with a stub builder.
// Fail closed: a run that is not accepted records nothing and leaves the job in build.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readPackageManager, type PackageManager } from "../../scripts/worktree/package-manager.mjs";
import { loadProjectAgents } from "./addenda.ts";
import { BUILD_FILE, parseBuildMd, type BuildFacts } from "./build.ts";
import { buildArgs, buildPrompt, feedbackFiles, type WorktreeInfo } from "./build-launch.ts";
import type { Clock } from "./clock.ts";
import { guardRecords } from "./guard.ts";
import { personFeedback } from "./human.ts";
import { INPUT_FILE, saveRawResult } from "./intake-result.ts";
import { agentsJson, lastResult } from "./intake-launch.ts";
import { launchAgent } from "./launch.ts";
import { acquireLock } from "./lock.ts";
import type { Config, Checks, Job } from "./schemas.ts";
import { recordVerdict, refusal, transition } from "./stages.ts";
import { jobId, readJob, writeJob } from "./store.ts";

export interface BuildRunDeps extends Clock {
  readVersion: () => string | null;
  /** The worktree for this issue on its own branch, made by the repo's worktree script. Throws when it cannot be. */
  worktree: (issue: number) => WorktreeInfo;
  /** Runs `claude` in `cwd` with the prompt on stdin; its stdout, or null when it could not run or timed out. */
  runClaude: (args: string[], prompt: string, cwd: string) => string | null;
  /** What git and GitHub say about the branch right now, with `report` left for the caller to fill. */
  observe: (worktree: string, branch: string, issue: number) => Omit<BuildFacts, "report">;
}

export type BuildRunResult =
  | { ok: true; status: "READY" | "BLOCKED"; stage: Job["stage"]; costUsd: number | null; refused: string | null; problem: string | null }
  | { ok: false; reason: string };

/** The run finished cleanly. The builder returns prose, so there is no schema to check, only the ending. */
export function acceptBuildRun(run: unknown): { ok: true } | { ok: false; reason: string } {
  if (typeof run !== "object" || run === null || Array.isArray(run)) return { ok: false, reason: "the run result is not an object" };
  const r = run as Record<string, unknown>;
  if (r["subtype"] !== "success") return { ok: false, reason: `the run ended with subtype ${JSON.stringify(r["subtype"])}, not success (a turn or budget cap, or an error)` };
  if (r["is_error"] !== false) return { ok: false, reason: "the run reported is_error" };
  return { ok: true };
}

/** The previous report is kept under a name no later round overwrites, so a fresh build.md is always this round's. */
function archivePrevious(jobDir: string): void {
  const file = path.join(jobDir, BUILD_FILE);
  if (!fs.existsSync(file)) return;
  for (let k = 1; ; k++) {
    const to = path.join(jobDir, `build.prev-${k}.md`);
    if (!fs.existsSync(to)) return void fs.renameSync(file, to);
  }
}

export function runBuild(root: string, issue: number, config: Config, checks: Checks, deps: BuildRunDeps, now: Date): BuildRunResult {
  const agent = loadProjectAgents(root).find((a) => a.name === "builder");
  if (!agent) return { ok: false, reason: "no builder agent in factory/agents" };
  const jobDir = path.join(root, "factory/jobs", jobId(issue));
  if (!fs.existsSync(jobDir)) return { ok: false, reason: `no job folder ${jobDir}` };
  const lockFile = path.join(jobDir, "build.lock");
  // One build run per job at a time. Exclusive create; a crash leaves it behind and the next run takes it over once its owner is gone (src/lock.ts).
  const held = acquireLock(lockFile, now);
  if (held !== null) return { ok: false, reason: held };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "build-run-"));
  try {
    const launched = readJob(root, jobId(issue));
    if (launched.stage !== "build") return { ok: false, reason: `the job is in ${launched.stage}, not build` };
    const inputFile = path.join(jobDir, INPUT_FILE);
    if (!fs.existsSync(inputFile)) return { ok: false, reason: `${inputFile} is missing: the ticket the builder reads is written by the intake run` };

    // From the main checkout, like the checks: a branch cannot widen what its builder may run.
    let packageManager: PackageManager;
    try { packageManager = readPackageManager(root); } catch (e) { return { ok: false, reason: e instanceof Error ? e.message : String(e) }; }
    let wt: WorktreeInfo;
    try { wt = deps.worktree(issue); } catch (e) { return { ok: false, reason: `no worktree: ${e instanceof Error ? e.message : String(e)}` }; }

    const agentsFile = path.join(work, "agents.json");
    fs.writeFileSync(agentsFile, agentsJson(agent, config));
    const args = buildArgs({ agent, agentsFile, jobDir, branch: wt.branch, base: wt.base, packageManager });
    const restoreRecords = guardRecords(jobDir);
    let stdout: string | null = null;
    const launch = launchAgent({ readVersion: deps.readVersion, spawn: () => {
      archivePrevious(jobDir); // before the prompt, which lists the report under its archived name
      const prompt = buildPrompt({
        issue, round: launched.round, worktree: wt.path, branch: wt.branch, base: wt.base, jobDir, inputFile,
        reportFile: path.join(jobDir, BUILD_FILE), config, checks, feedback: feedbackFiles(jobDir, launched.round), personFeedback: personFeedback(jobDir),
      });
      stdout = deps.runClaude(args, prompt, wt.path);
      return { exitCode: 0 };
    } });
    if (!launch.launched) return { ok: false, reason: launch.message };

    const touched = restoreRecords(); // first, so that nothing after it can fail and leave a forged record behind
    const run = stdout === null ? { unreadable: "claude did not run to completion (spawn failure or timeout)" } : lastResult(stdout);
    const rawFile = path.basename(saveRawResult(jobDir, run, "build"));
    if (touched.length > 0) return { ok: false, reason: `the builder changed records that are not its own (${touched.join(", ")}); they were put back, and any version it wrote is kept as tampered-<n>-<name>` };
    const accepted = acceptBuildRun(run);
    if (!accepted.ok) return { ok: false, reason: accepted.reason };

    // Read the job only now: another process may have moved it while the builder ran.
    const job = readJob(root, jobId(issue));
    if (job.stage !== "build" || job.round !== launched.round || job.verdicts.length !== launched.verdicts.length) {
      return { ok: false, reason: "the job changed while the builder ran; this result is for an older state and was not recorded" };
    }

    const reportFile = path.join(jobDir, BUILD_FILE);
    const report = fs.existsSync(reportFile) ? parseBuildMd(fs.readFileSync(reportFile, "utf8")) : null;
    if (report === null || !report.ok) return { ok: false, reason: report === null ? "the builder wrote no build.md" : report.reason };

    const at = deps.clock();
    const cost = (run as Record<string, unknown>)["total_cost_usd"];
    const costUsd = typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
    // BLOCKED is recorded as ESCALATE: a person must decide. READY is PROCEED: the work moves on.
    let next = recordVerdict(job, "builder", report.status === "READY" ? "PROCEED" : "ESCALATE", at, undefined, costUsd);
    next = { ...next, verdicts: next.verdicts.map((v, i, all) => (i === all.length - 1 ? { ...v, raw: rawFile } : v)) };

    let refused: string | null = null;
    let problem: string | null = null;
    if (report.status === "BLOCKED") {
      // A builder can open a draft PR and then stop BLOCKED. Record it so reject can close it. Observing
      // failing must not lose the verdict: the job still moves, and the problem is reported.
      try {
        const pr = deps.observe(wt.path, wt.branch, issue).pr;
        if (pr !== null) next = { ...next, pr: pr.number };
      } catch (e) {
        problem = `could not observe the branch for an open PR, so none is recorded: ${e instanceof Error ? e.message : String(e)}`;
      }
      next = transition(next, "needs-human", config, "builder", at);
    } else {
      const facts: BuildFacts = { ...deps.observe(wt.path, wt.branch, issue), report };
      refused = refusal(next, "gate", config, { build: facts });
      if (refused === null) {
        next = transition({ ...next, pr: facts.pr?.number ?? next.pr }, "gate", config, "builder", at, { build: facts });
      } else if (facts.pr !== null) {
        next = { ...next, pr: facts.pr.number }; // the PR exists even when the move is refused
      }
    }
    writeJob(root, next);
    return { ok: true, status: report.status, stage: next.stage, costUsd: costUsd ?? null, refused, problem };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(lockFile, { force: true });
  }
}
