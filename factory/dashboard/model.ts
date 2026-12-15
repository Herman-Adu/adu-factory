// What the page shows, worked out from job.json alone. Every file goes through the spine's
// versioned schema (migrateJob + JobSchema); one that fails becomes a problem naming the file,
// and the other jobs still render. No per-file request is needed to learn a verdict: the chips
// come from `verdicts`, `gate` and `history`.
import fs from "node:fs";
import path from "node:path";

import { route } from "../src/route.ts";
import { JobSchema, STAGES, type Config, type Job } from "../src/schemas.ts";
import { migrateJob } from "../src/store.ts";
import { JOB_ID, jobsDir } from "./files.ts";

export type ChipState = "PASS" | "CHANGES" | "FAIL" | "pending";
export interface Chip { label: string; state: ChipState }
export interface RoundView { round: number; gate: Chip; reviewers: Chip[] }
export interface Waiting { kind: "needs-info" | "needs-human"; label: string; next: string }

export interface JobView {
  id: string;
  issue: number;
  title: string;
  issueUrl: string | null;
  pr: number | null;
  prUrl: string | null;
  stage: string;
  surface: string;
  risk: string | null;
  rounds: RoundView[];
  costUsd: number;
  startedAt: string;
  finishedAt: string | null;
  updatedAt: string;
  /** An agent is working on this stage. */
  running: boolean;
  waiting: Waiting | null;
}

export interface Problem { file: string; message: string }
export interface Board {
  jobs: JobView[];
  problems: Problem[];
  totals: { jobs: number; running: number; costUsd: number };
}

/** Stages in which an agent (or the gate) is working, so the card pulses. */
export const RUNNING_STAGES = new Set(["intake", "build", "gate", "review", "approve", "merging"]);

const TITLE_BYTES = 4096;

/** `issue.md`'s first heading or line, when something has saved the issue there. Read only. */
function titleOf(folder: string, issue: number): string {
  try {
    const fd = fs.openSync(path.join(folder, "issue.md"), "r");
    try {
      const buf = Buffer.alloc(TITLE_BYTES);
      const n = fs.readSync(fd, buf, 0, TITLE_BYTES, 0);
      const line = buf.toString("utf8", 0, n).split(/\r?\n/).map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean);
      if (line) return line.slice(0, 200);
    } finally {
      fs.closeSync(fd);
    }
  } catch { /* no issue.md yet */ }
  return `Issue #${issue}`;
}

const chipOfVerdict = (v: string | undefined): ChipState =>
  v === undefined ? "pending" : v === "APPROVE" ? "PASS" : v === "CHANGES" ? "CHANGES" : "FAIL";

const short = (agent: string) => agent.replace(/^reviewer-/, "");

function roundsOf(job: Job, config: Config | null): RoundView[] {
  const routed = config && job.risk ? route(job.surface, job.risk, config).reviewers : [];
  const rounds: RoundView[] = [];
  for (let n = 1; n <= job.round; n++) {
    const verdicts = job.verdicts.filter((v) => v.round === n);
    const reviewerVerdicts = verdicts.filter((v) => v.agent.startsWith("reviewer-"));
    // Only the latest gate result is kept, so an earlier round's gate is read from what followed
    // it: reviewers spoke (it passed), or the job went back to build (it failed).
    let gate: ChipState;
    if (job.gate && job.gate.round === n) gate = job.gate.passed ? "PASS" : "FAIL";
    else if (reviewerVerdicts.length) gate = "PASS";
    else gate = n < job.round ? "FAIL" : "pending";

    // Routed reviewers show once the gate has passed, and as pending while the gate is still
    // running; a failed gate means nobody reviews that round.
    const reviewers: Chip[] = [];
    if (gate === "PASS" || (gate === "pending" && n === job.round)) {
      const names = [...new Set([...routed, ...reviewerVerdicts.map((v) => v.agent)])];
      for (const agent of names) {
        const mine = reviewerVerdicts.filter((v) => v.agent === agent).at(-1);
        reviewers.push({ label: short(agent), state: chipOfVerdict(mine?.verdict) });
      }
    }
    rounds.push({ round: n, gate: { label: "gate", state: gate }, reviewers });
  }
  return rounds;
}

function waitingOf(job: Job): Waiting | null {
  if (job.stage === "needs-info") {
    return { kind: "needs-info", label: "asked the author", next: `Waiting on the author. Answer arrives on issue #${job.issue}; the job then returns to intake.` };
  }
  if (job.stage === "needs-human") {
    const pr = job.pr ? `Merge PR #${job.pr} to approve it, or` : "Review it, then";
    return { kind: "needs-human", label: "your call", next: `${pr} comment to send the job back to build.` };
  }
  return null;
}

export function viewOf(id: string, job: Job, config: Config | null, repo: string | null, folder: string): JobView {
  const base = repo ? `https://github.com/${repo}` : null;
  return {
    id,
    issue: job.issue,
    title: titleOf(folder, job.issue),
    issueUrl: base ? `${base}/issues/${job.issue}` : null,
    pr: job.pr,
    prUrl: base && job.pr ? `${base}/pull/${job.pr}` : null,
    stage: job.stage,
    surface: job.surface,
    risk: job.risk,
    rounds: roundsOf(job, config),
    costUsd: job.verdicts.reduce((sum, v) => sum + (v.costUsd ?? 0), 0),
    startedAt: job.timings.startedAt,
    finishedAt: job.timings.finishedAt,
    updatedAt: job.timings.updatedAt,
    running: RUNNING_STAGES.has(job.stage),
    waiting: waitingOf(job),
  };
}

function describe(raw: unknown, error: unknown): string {
  if (error instanceof SyntaxError) return `not valid JSON (${error.message})`;
  const stage = raw !== null && typeof raw === "object" ? (raw as { stage?: unknown }).stage : undefined;
  if (stage !== undefined && !(STAGES as readonly unknown[]).includes(stage)) return `unknown stage ${JSON.stringify(stage)}`;
  const issues = (error as { issues?: { path: PropertyKey[]; message: string }[] }).issues;
  if (issues) return issues.slice(0, 3).map((i) => `${i.path.map(String).join(".") || "(file)"}: ${i.message}`).join("; ");
  return (error as Error).message;
}

/** Read every `factory/jobs/<id>/job.json`. Never writes, never throws on a bad job. */
export function readBoard(root: string, config: Config | null, repo: string | null): Board {
  const jobs: JobView[] = [];
  const problems: Problem[] = [];
  let ids: string[] = [];
  try {
    ids = fs.readdirSync(jobsDir(root), { withFileTypes: true }).filter((e) => e.isDirectory() && JOB_ID.test(e.name)).map((e) => e.name).sort();
  } catch { /* no jobs folder yet */ }

  for (const id of ids) {
    const folder = path.join(jobsDir(root), id);
    const file = `factory/jobs/${id}/job.json`;
    let text: string;
    try {
      text = fs.readFileSync(path.join(folder, "job.json"), "utf8");
    } catch (e) {
      // No job.json yet is a job being created; any other failure is worth a banner.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") problems.push({ file, message: `cannot be read (${(e as Error).message})` });
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
      jobs.push(viewOf(id, JobSchema.parse(migrateJob(raw)), config, repo, folder));
    } catch (e) {
      problems.push({ file, message: describe(raw, e) });
    }
  }

  // Newest first, the way the columns are read.
  jobs.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.issue - a.issue);
  return {
    jobs,
    problems,
    totals: {
      jobs: jobs.length,
      running: jobs.filter((j) => j.running).length,
      costUsd: jobs.reduce((sum, j) => sum + j.costUsd, 0),
    },
  };
}
