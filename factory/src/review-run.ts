// One live review round: run every routed reviewer that has not yet spoken this round, in parallel, wait for
// all of them, record each verdict and its cost, write round-<n>/review-<lens>.md, and then let the stage
// rules pick the next stage. When a reviewer among them looks at pages, the branch's app is up while they run.
// Process spawning and git are injected, so the whole join is testable with stub reviewers and no model. Fail closed: a reviewer whose run is not accepted records nothing and the job
// stays in review, so a run again asks only the ones still missing.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadProjectAgents } from "./addenda.ts";
import type { Agent } from "./agents.ts";
import { attempt } from "./attempt.ts";
import { BUILD_FILE } from "./build.ts";
import type { WorktreeInfo } from "./build-launch.ts";
import type { Clock } from "./clock.ts";
import { personFeedback } from "./human.ts";
import { INPUT_FILE, saveRawResult } from "./intake-result.ts";
import { agentsJson, lastResult } from "./intake-launch.ts";
import { launchAgent } from "./launch.ts";
import { acquireLock } from "./lock.ts";
import { PAGE_TOOLS, readScreenshots, renderPage, type App, type Screenshot } from "./page.ts";
import type { AppRunner } from "./app-box.ts";
import { browserConfig } from "./page-run.ts";
import { APP_LOG, DIFF_FILE, acceptReview, decideReview, earlierFile, earlierFindings, lensOf, nextAfterReview, pageFolder, renderEarlier, renderReview, reviewDir, reviewFile, type EarlierFinding } from "./review.ts";
import { reviewArgs, reviewPrompt } from "./review-launch.ts";
import type { BranchDiff } from "./review-observe.ts";
import { chooseReviewers } from "./route.ts";
import type { Config, Job, Risk, Stage, Verdict } from "./schemas.ts";
import { recordVerdict, transition, verdictOf } from "./stages.ts";
import { jobId, readJob, writeJob } from "./store.ts";

export interface ReviewRunDeps extends Clock {
  readVersion: () => string | null;
  /** The worktree for this issue on its own branch. Throws when it cannot be had. */
  worktree: (issue: number) => WorktreeInfo;
  /** What the branch changed against its base. Throws when git cannot say. */
  diff: (worktree: string, base: string) => BranchDiff;
  /** The branch's app, started and stopped around the reviewers that look at it. */
  app: AppRunner;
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
      /** What a person has to finish, such as an app that is still up. The verdicts stand. */
      problems: string[];
    }
  | { ok: false; reason: string };

/** The screenshots a reviewer left, or why they cannot be had. */
type Look = { taken: Screenshot[] } | { unreadable: string };

/** Another process moved the job or gave a verdict since `seen` was read. */
const movedSince = (seen: Job, now: Job): boolean =>
  now.stage !== seen.stage || now.round !== seen.round || now.verdicts.length !== seen.verdicts.length;

/** Leaves only the screenshots in a reviewer's folder: its browser also saves page snapshots there as it works. Throws when they cannot be read. */
function keepScreenshots(folder: string, problems: string[]): Screenshot[] {
  const taken = readScreenshots(folder);
  const rest = fs.readdirSync(folder).filter((f) => !taken.some((s) => s.file === f));
  // Its browser may still be closing, and a review that was paid for is not lost over that.
  attempt(problems, `${folder} holds more than screenshots`, () => { for (const f of rest) fs.rmSync(path.join(folder, f), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  return taken;
}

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
    const { job: launched, risk, reviewers: routed } = chooseReviewers(found, diff.files, config);

    // Every routed reviewer must exist before any money is spent: a missing one is a refusal, never a skip.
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

    // Making the worktree and starting the app can take minutes: a job that moved meanwhile is not written over.
    const moved = () => movedSince(found, readJob(root, jobId(issue)));
    if (moved()) return { ok: false, reason: "the job changed while its worktree was made; nothing was launched" };

    const roundDir = path.join(jobDir, reviewDir(launched.round));
    fs.mkdirSync(roundDir, { recursive: true });
    const looks = (name: string): boolean => (agents.get(name) as Agent).tools.some((t) => PAGE_TOOLS.includes(t));
    const appLog = path.join(roundDir, APP_LOG);
    let app: App = { kind: "none" };
    const diffFile = path.join(roundDir, DIFF_FILE);
    const buildFile = path.join(jobDir, BUILD_FILE);
    const shared = {
      issue, round: launched.round, risk, surfaces: launched.surfaces, worktree: wt.path, branch: wt.branch, base: wt.base,
      inputFile, diffFile, buildFile: fs.existsSync(buildFile) ? buildFile : null,
      feedback: personFeedback(jobDir),
    };
    if (todo.some(looks)) {
      try { app = await deps.app.start(wt, appLog); } catch (e) { return { ok: false, reason: `the branch's app could not be started: ${e instanceof Error ? e.message : String(e)}` }; }
    }
    const problems: string[] = [];
    const stopApp = () => { if (app.kind !== "none") attempt(problems, "the branch's app may still be up", () => deps.app.stop(appLog)); };
    let runs: { name: string; run: unknown; rawFile: string; page: Look | null }[] | null = null;
    try {
      if (!moved()) {
        const prepared = todo.map(prepare); // all of them before the first is paid for
        // On record before any of them runs, so every reader sees who this round waits for.
        writeJob(root, launched);
        fs.writeFileSync(diffFile, diff.patch);
        // Every one has ended before anything is thrown: the app stays up for the others, and what they cost is on disk.
        const settled = await Promise.allSettled(prepared.map(review));
        const broken = settled.find((s) => s.status === "rejected");
        if (broken) throw broken.reason;
        runs = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
      }
    } catch (e) {
      stopApp();
      throw problems.length === 0 ? e : new Error([e instanceof Error ? e.message : String(e), ...problems].join("; "), { cause: e });
    }
    stopApp();
    if (runs === null) return { ok: false, reason: ["the job changed while its app was started; nothing was launched", ...problems].join("; ") };

    /** Writes what one reviewer is launched with. */
    function prepare(name: string): { name: string; args: string[]; prompt: string; folder: string | null } {
      const pinned = agents.get(name) as Agent;
      // With no app up there is no browser either, and an agent is not told of tools it does not have.
      const agent = app.kind === "up" ? pinned : { ...pinned, tools: pinned.tools.filter((t) => !PAGE_TOOLS.includes(t)) };
      const agentsFile = path.join(work, `${name}.agents.json`);
      fs.writeFileSync(agentsFile, agentsJson(agent, config, risk));
      const open = earlier.get(name) as EarlierFinding[];
      const openFile = path.join(jobDir, earlierFile(launched.round, name));
      if (open.length > 0) fs.writeFileSync(openFile, renderEarlier(open));

      const folder = path.join(roundDir, pageFolder(name));
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // from a run that was not accepted: its screenshots are not this one's
      let browserFile: string | null = null;
      if (looks(name) && app.kind === "up") {
        fs.mkdirSync(folder);
        browserFile = path.join(work, `${name}.mcp.json`);
        fs.writeFileSync(browserFile, JSON.stringify(browserConfig(folder, app)));
      }

      const last = launched.verdicts.findLast((v) => v.agent === name && v.round < launched.round && v.raw !== undefined);
      const prompt = reviewPrompt({
        ...shared,
        previousReview: last === undefined ? null : path.join(jobDir, reviewFile(last.round, name)),
        earlier: open.length === 0 ? null : { file: openFile, count: open.length },
        page: looks(name) ? { app, screenshots: folder } : null,
      });
      return { name, prompt, args: reviewArgs({ agent, agentsFile, jobDir, earlierCount: open.length, browserFile }), folder: browserFile === null ? null : folder };
    }

    /** Runs one, and saves its result before anything else can fail: the money was spent. */
    async function review({ name, args, prompt, folder }: ReturnType<typeof prepare>) {
      const stdout = await deps.runClaude(args, prompt, wt.path);
      const run: unknown = stdout === null ? { unreadable: "claude did not run to completion (spawn failure or timeout)" } : lastResult(stdout);
      const rawFile = path.basename(saveRawResult(jobDir, run, `review-${lensOf(name)}`));
      let page: Look | null = null;
      if (folder !== null) {
        try { page = { taken: keepScreenshots(folder, problems) }; } catch (e) { page = { unreadable: `its screenshots could not be read: ${e instanceof Error ? e.message : String(e)}` }; }
      }
      return { name, run, rawFile, page };
    }

    // Read the job only now: another process may have moved it while the reviewers ran.
    let job: Job = readJob(root, jobId(issue));
    if (movedSince(launched, job)) {
      return { ok: false, reason: ["the job changed while the reviewers ran; these results are for an older state and were not recorded", ...problems].join("; ") };
    }

    const at = deps.clock();
    const reviews: ReviewOutcome[] = [];
    const failed: { agent: string; reason: string }[] = [];
    for (const { name, run, rawFile, page } of runs) {
      const open = earlier.get(name) as EarlierFinding[];
      const taken = page === null ? null : "taken" in page ? page.taken : [];
      const accepted = acceptReview(run, open.length, taken);
      const unread = page !== null && "unreadable" in page ? page.unreadable : null;
      if (!accepted.ok) { failed.push({ agent: name, reason: unread ?? accepted.reason }); continue; }
      const { verdict, override } = decideReview(accepted.review, open, looks(name) && app.kind === "down");
      const cost = (run as Record<string, unknown>)["total_cost_usd"];
      const costUsd = typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
      job = recordVerdict(job, name, verdict, at, undefined, costUsd);
      job = { ...job, verdicts: job.verdicts.map((v, i, all) => (i === all.length - 1 ? { ...v, raw: rawFile } : v)) };
      fs.writeFileSync(path.join(jobDir, reviewFile(job.round, name)), renderReview(name, accepted.review, verdict, override, open,
        looks(name) ? renderPage(app, accepted.review.page, taken ?? [], pageFolder(name)) : null));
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
    return { ok: true, reviews, failed, added, stage: job.stage, problems };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(lockFile, { force: true });
  }
}
