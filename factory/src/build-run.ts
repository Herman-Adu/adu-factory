// One live build run: make the worktree, launch the builder in a sandbox, accept or refuse its result, read
// build.md, bring its commits back, push them and open the PR, record the verdict and cost, and move the job only if the spine's
// rules allow it. The builder never sees the job folder, only copies of the files it needs: a run that is killed, or one that
// writes over them, leaves every record here as it was.
// The sandbox, git and GitHub are injected, so the whole join is testable with a stub builder.
// Fail closed: a run that is not accepted records nothing and leaves the job in build.
import fs from "node:fs";
import path from "node:path";

import { readPackageManager, type PackageManager } from "../../scripts/worktree/package-manager.mjs";
import { loadProjectAgents } from "./addenda.ts";
import { messageOf } from "./attempt.ts";
import { BUILD_FILE, PR_FILE, parseBuildMd, parsePrText, type BuildFacts } from "./build.ts";
import { BOX_JOB_DIR, type BuildBox } from "./build-box.ts";
import { buildArgs, buildPrompt, feedbackFiles, type WorktreeInfo } from "./build-launch.ts";
import type { Clock } from "./clock.ts";
import { WORKSPACE, type Taken } from "./code-box.ts";
import { protectedViolations } from "./gate.ts";
import { personFeedback } from "./human.ts";
import { INPUT_FILE, saveRawResult } from "./intake-result.ts";
import { agentsJson, lastResult } from "./intake-launch.ts";
import { launchAgent } from "./launch.ts";
import { acquireLock } from "./lock.ts";
import type { Config, Checks, Job } from "./schemas.ts";
import { recordVerdict, refusal, transition } from "./stages.ts";
import { jobId, readJob, writeJob } from "./store.ts";

export interface BuildRunDeps extends Clock {
  /** The worktree for this issue on its own branch, made by the repo's worktree script. Throws when it cannot be. */
  worktree: (issue: number) => WorktreeInfo;
  /** The builder's sandbox, with the branch in it. Throws when there is none to be had: the builder never runs anywhere else. */
  open: (issue: number, wt: WorktreeInfo) => BuildBox;
  /** Every path the branch changes against its base. */
  changed: (wt: WorktreeInfo) => string[];
  /** Pushes the branch and opens its draft PR, or updates the open one. Throws when either is refused. */
  publish: (wt: WorktreeInfo, text: { title: string; body: string }) => void;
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
  let box: BuildBox | null = null;
  try {
    const launched = readJob(root, jobId(issue));
    if (launched.stage !== "build") return { ok: false, reason: `the job is in ${launched.stage}, not build` };
    const inputFile = path.join(jobDir, INPUT_FILE);
    if (!fs.existsSync(inputFile)) return { ok: false, reason: `${inputFile} is missing: the ticket the builder reads is written by the intake run` };

    // From the main checkout, like the checks: a branch cannot widen what its builder may run.
    let packageManager: PackageManager;
    try { packageManager = readPackageManager(root); } catch (e) { return { ok: false, reason: messageOf(e) }; }
    let wt: WorktreeInfo;
    try { wt = deps.worktree(issue); } catch (e) { return { ok: false, reason: `no worktree: ${messageOf(e)}` }; }
    let opened: BuildBox;
    try { box = opened = deps.open(issue, wt); } catch (e) { return { ok: false, reason: messageOf(e) }; }

    let stdout: string | null = null;
    const launch = launchAgent({ readVersion: opened.readVersion, spawn: () => {
      archivePrevious(jobDir); // before the prompt, which lists the report under its archived name
      const give = (file: string): string => opened.give(path.relative(jobDir, file).replaceAll("\\", "/"), fs.readFileSync(file));
      const earlierPr = path.join(jobDir, PR_FILE);
      if (fs.existsSync(earlierPr)) give(earlierPr);
      const agentsFile = opened.give("agents.json", agentsJson(agent, config));
      const prompt = buildPrompt({
        issue, round: launched.round, worktree: WORKSPACE, branch: wt.branch, base: wt.base, jobDir: BOX_JOB_DIR, inputFile: give(inputFile),
        reportFile: `${BOX_JOB_DIR}/${BUILD_FILE}`, prFile: `${BOX_JOB_DIR}/${PR_FILE}`, config, checks,
        setupLog: opened.setupProblem === null ? null : opened.give("setup.log", opened.setupProblem),
        feedback: feedbackFiles(jobDir, launched.round).map(give), personFeedback: personFeedback(jobDir).map(give),
      });
      stdout = opened.runClaude(buildArgs({ agent, agentsFile, jobDir: BOX_JOB_DIR, base: wt.base, packageManager }), prompt);
      return { exitCode: 0 };
    } });
    if (!launch.launched) return { ok: false, reason: launch.message };

    const run = stdout === null ? { unreadable: "claude did not run to completion (spawn failure or timeout)" } : lastResult(stdout);
    const rawFile = path.basename(saveRawResult(jobDir, run, "build"));
    const accepted = acceptBuildRun(run);
    // Its files and commits are kept also when the run hit a cap: they were paid for, and the next run goes on from them.
    const taken = opened.take();
    try {
      for (const name of [BUILD_FILE, PR_FILE]) {
        const text = opened.read(name);
        if (text !== null) fs.writeFileSync(path.join(jobDir, name), text);
      }
    } catch (e) { return { ok: false, reason: messageOf(e) }; }
    if (!accepted.ok) return { ok: false, reason: taken.ok ? accepted.reason : `${accepted.reason}; ${taken.reason}` };

    // Read the job only now: another process may have moved it while the builder ran.
    const job = readJob(root, jobId(issue));
    if (job.stage !== "build" || job.round !== launched.round || job.verdicts.length !== launched.verdicts.length) {
      return { ok: false, reason: "the job changed while the builder ran; this result is for an older state and was not recorded" };
    }

    const reportFile = path.join(jobDir, BUILD_FILE);
    const report = fs.existsSync(reportFile) ? parseBuildMd(fs.readFileSync(reportFile, "utf8")) : null;
    if (report === null || !report.ok) return { ok: false, reason: report === null ? "the builder wrote no build.md" : report.reason };

    // A push starts the workflows of what is pushed, so a branch that changes a protected path is not pushed at all. The builder was
    // told to stop there, so it is taken as if it had.
    let touched: string[] = [];
    let unread: string | null = null; // the run was paid for, so not knowing stops the push and not the record
    if (report.status === "READY" && taken.ok) {
      try { touched = protectedViolations(deps.changed(wt), config.protectedPaths); } catch (e) { unread = messageOf(e); }
    }
    const status = touched.length > 0 ? "BLOCKED" : report.status;

    const at = deps.clock();
    const cost = (run as Record<string, unknown>)["total_cost_usd"];
    const costUsd = typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
    // BLOCKED is recorded as ESCALATE: a person must decide. READY is PROCEED: the work moves on.
    let next = recordVerdict(job, "builder", status === "READY" ? "PROCEED" : "ESCALATE", at, undefined, costUsd);
    next = { ...next, verdicts: next.verdicts.map((v, i, all) => (i === all.length - 1 ? { ...v, raw: rawFile } : v)) };

    let refused: string | null = null;
    let problem: string | null = null;
    if (status === "BLOCKED") {
      // An earlier round can have opened a PR. Record it so reject can close it. Observing
      // failing must not lose the verdict: the job still moves, and the problem is reported.
      const problems = touched.length > 0 ? [`the builder reported READY, but the branch changes protected paths (${touched.join(", ")}), so it was not pushed`] : [];
      const reason = problems[0];
      if (!taken.ok) problems.push(taken.reason);
      try {
        const pr = deps.observe(wt.path, wt.branch, issue).pr;
        if (pr !== null) next = { ...next, pr: pr.number };
      } catch (e) {
        problems.push(`could not observe the branch for an open PR, so none is recorded: ${messageOf(e)}`);
      }
      if (problems.length > 0) problem = problems.join("; ");
      next = transition(next, "needs-human", config, "builder", at, reason === undefined ? {} : { reason });
    } else {
      refused = unread === null ? publish(opened, taken, wt) : `nothing was pushed: what the branch changes could not be read: ${unread}`;
      if (refused === null) {
        const facts: BuildFacts = { ...deps.observe(wt.path, wt.branch, issue), report };
        refused = refusal(next, "gate", config, { build: facts });
        if (facts.pr !== null) next = { ...next, pr: facts.pr.number }; // the PR exists even when the move is refused
        if (refused === null) next = transition(next, "gate", config, "builder", at, { build: facts });
      }
    }
    writeJob(root, next);
    return { ok: true, status, stage: next.stage, costUsd: costUsd ?? null, refused, problem };
  } finally {
    (box as BuildBox | null)?.close();
    fs.rmSync(lockFile, { force: true });
  }

  /** Sends a READY branch to GitHub; why it was not sent, or null. */
  function publish(from: BuildBox, taken: Taken, wt: WorktreeInfo): string | null {
    if (!taken.ok) return `nothing was pushed: ${taken.reason}`;
    try {
      if (!from.clean()) return "nothing was pushed: the builder left changes it did not commit";
      const file = path.join(jobDir, PR_FILE);
      const text = parsePrText(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "", issue);
      if (!text.ok) return `nothing was pushed: ${text.reason}`;
      deps.publish(wt, text);
      return null;
    } catch (e) {
      return `the branch or its PR did not reach GitHub: ${messageOf(e)}`;
    }
  }
}
