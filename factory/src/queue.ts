// The queue and `job create`, as pure rules: what to do with each labelled issue, and when a job may
// be made. No I/O: bin/job reads GitHub and the job folders and passes the facts in, so every rule is
// tested without a model, a network or a clock.
//
// A job holds a concurrency slot while it is in a stage something is running in. A job that is parked
// (waiting for a person, or for an agent this repo does not have yet) holds none, or it would starve the
// queue. The queue never hands out more `resume`/`new` rows than there are slots.
import type { Role } from "./agents.ts";
import { HEADER } from "./intake-comment.ts";
import { labelClash, surfaceOf, type IssueComment, type IssueFacts } from "./intake.ts";
import type { Config, Job, JobConfig, Stage } from "./schemas.ts";
import { autoMergeOff, isApproved, isTerminal, PARKED } from "./stages.ts";
import { jobId } from "./store.ts";

export type Action = "resume" | "new" | "hold" | "wait" | "skip";
export interface Row {
  action: Action;
  issue: number;
  /** The job id, or "-" when there is none yet. */
  job: string;
  stage: string;
  note: string;
}

/** The agent each stage needs. A stage not listed runs a script, or nothing. */
const STAGE_ROLE: Partial<Record<Stage, Role>> = { queued: "intake", intake: "intake", build: "builder", review: "reviewer", approve: "approver" };

/** Why a job cannot run right now with what this repo has, or null when it can. */
export function blockedReason(job: Job, roles: ReadonlySet<Role>, config: Config & Partial<JobConfig>): string | null {
  if (isTerminal(job.stage) || PARKED.includes(job.stage)) return null;
  if (awaitsPersonToMerge(job, config)) return `merge PR #${job.pr}, then run job reconcile ${job.issue} (${autoMergeOff(config)})`;
  // Left in merging by a crash, and `job merge` may no longer finish it: it must not hold a slot for a refusal.
  if (job.stage === "merging" && !config.autoMerge) return `run job advance ${job.issue} needs-human, then merge PR #${job.pr} (${autoMergeOff(config)})`;
  const role = STAGE_ROLE[job.stage];
  // An approved job has no approver left to run: with autoMerge on, `job merge` is its next step.
  if (role !== undefined && !roles.has(role) && !(job.stage === "approve" && isApproved(job))) {
    return `waiting at ${job.stage}: no ${role} agent in this repo yet`;
  }
  return null;
}

/** The approver approved and autoMerge is off: the PR is left ready, and only a person merges it. It holds no slot. */
export const awaitsPersonToMerge = (job: Job, config: Config): boolean =>
  job.stage === "approve" && job.pr !== null && !config.autoMerge && isApproved(job);

/** Stages a job is worked in. Waiting for a person and finished are not. */
const isRunningStage = (s: Stage) => !isTerminal(s) && !PARKED.includes(s);

/** Jobs holding a slot: in a running stage, and able to run. */
export const slotHolders = (jobs: Job[], roles: ReadonlySet<Role>, config: Config): Job[] =>
  jobs.filter((j) => isRunningStage(j.stage) && blockedReason(j, roles, config) === null);

/** The refusal for a full house, shared by `job create` and the needs-info move. Null when a slot is free. */
export function noSlot(holders: Job[], config: Config): string | null {
  return holders.length >= config.concurrency ? `concurrency ${config.concurrency} reached; running: ${holders.map((j) => jobId(j.issue)).join(", ")}` : null;
}

/** Moves that bring a parked or finished job back to work: each takes a slot like a new job. */
const TAKES_SLOT = new Set(["needs-info>intake", "needs-human>build", "rejected>intake"]);

/** The refusal for a move that needs a free slot and has none, or null (no slot needed, or one is free). */
export function slotRefusal(from: Stage, to: Stage, jobs: Job[], roles: ReadonlySet<Role>, config: Config): string | null {
  return TAKES_SLOT.has(`${from}>${to}`) ? noSlot(slotHolders(jobs, roles, config), config) : null;
}

/** What a job has cost so far, from its verdicts. */
export const costOf = (j: Job): number => j.verdicts.reduce((sum, v) => sum + (v.costUsd ?? 0), 0);

const money = (n: number) => `$${n.toFixed(2)}`;

/** Time worked on a job: start to finish, or to its last change while it is parked or running. One figure for `job summary` and the dashboard. */
export const workedMs = (j: Job): number => Date.parse(j.timings.finishedAt ?? j.timings.updatedAt) - Date.parse(j.timings.startedAt);

export function duration(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return m > 0 ? `${m}m` : `${Math.floor(ms / 1000)}s`;
}

/** One aligned table, a row per job, then a total. Cost is what the factory's agents cost at API prices, not a bill. */
export function summaryTable(jobs: Job[]): string {
  if (jobs.length === 0) return "no jobs";
  const rows = [
    ["job", "issue", "stage", "round", "PR", "cost", "time"],
    ...jobs.map((j) => [
      jobId(j.issue), String(j.issue), j.stage, String(j.round), j.pr === null ? "-" : `#${j.pr}`, money(costOf(j)),
      duration(workedMs(j)),
    ]),
  ];
  const width = rows[0]!.map((_, c) => Math.max(...rows.map((r) => (r[c] as string).length)));
  const lines = rows.map((r) => r.map((cell, c) => cell.padEnd(width[c] as number)).join("  ").trimEnd());
  const total = jobs.reduce((sum, j) => sum + costOf(j), 0);
  return [...lines, `total ${money(total)}, API-equivalent cost of the factory's agents only`].join("\n");
}

/** Why `job create` must refuse, one line each; empty means go. */
export function createRefusals(issue: IssueFacts, config: Config, jobs: Job[], roles: ReadonlySet<Role>): string[] {
  const out: string[] = [];
  if (issue.isPullRequest) out.push(`#${issue.number} is a pull request, not an issue`);
  if (issue.state !== "open") out.push(`#${issue.number} is ${issue.state}, not open`);
  if (!issue.labels.includes(config.queueLabel)) out.push(`#${issue.number} is not labelled ${config.queueLabel}`);
  const clash = labelClash(issue.labels, config);
  if (clash !== null) out.push(`#${issue.number}: ${clash}`);
  const surfaces = issue.labels.filter((l) => l.startsWith("surface:"));
  const surface = surfaces.length === 1 ? surfaceOf(surfaces) : null;
  if (surface === null || !config.surfaces.includes(surface)) {
    out.push(`needs exactly one valid surface:* label (one of ${config.surfaces.join(", ")}), found ${surfaces.length === 0 ? "none" : surfaces.join(", ")}`);
  }
  const full = noSlot(slotHolders(jobs, roles, config), config);
  if (full !== null) out.push(full);
  return out;
}

/**
 * True when someone other than the factory commented after the job entered needs-info. The factory's
 * own question is posted just after that move, so it is skipped by its header, never by timing.
 */
export function hasReply(job: Job, comments: IssueComment[]): boolean {
  const since = [...job.history].reverse().find((h) => h.stage === "needs-info")?.at;
  if (since === undefined) return false;
  const after = Date.parse(since); // GitHub's timestamps have no milliseconds, ours do: compare instants, not strings
  return comments.some((c) => Date.parse(c.createdAt) > after && c.userType !== "Bot" && !c.body.startsWith(HEADER));
}

export interface QueueIssue {
  number: number;
  title: string;
  labels: string[];
}

export interface QueueInput {
  /** Open issues carrying the queue label; pull requests already left out. */
  issues: QueueIssue[];
  jobs: Job[];
  config: JobConfig;
  roles: ReadonlySet<Role>;
  /** Has the author answered this needs-info job's question? Only asked of needs-info jobs. */
  replied: (job: Job) => boolean;
  /** Is this job's PR merged? Only asked of needs-human jobs with a PR, and of approved jobs waiting for a person to merge. */
  prMerged: (job: Job) => boolean;
}

export function planQueue(input: QueueInput): Row[] {
  const { config, roles } = input;
  const row = (action: Action, issue: number, job: Job | null, note: string): Row => ({ action, issue, job: job ? jobId(job.issue) : "-", stage: job ? job.stage : "-", note });
  const byIssue = new Map(input.jobs.map((j) => [j.issue, j]));
  const listed = new Set(input.issues.map((i) => i.number));
  const holders = slotHolders(input.jobs, roles, config);

  const running: Row[] = [];
  const candidates: { row: Row; surface: string | null }[] = [];
  const other: Row[] = [];
  const reconcile: Row[] = [];

  for (const issue of [...input.issues].sort((a, b) => a.number - b.number)) {
    const job = byIssue.get(issue.number) ?? null;
    if (job === null) {
      const clash = labelClash(issue.labels, config);
      if (clash !== null) {
        other.push(row("skip", issue.number, null, clash));
        continue;
      }
      const s = surfaceOf(issue.labels);
      candidates.push({ row: row("new", issue.number, null, issue.title), surface: s });
    } else if (job.stage === "needs-info") {
      if (input.replied(job)) candidates.push({ row: row("resume", issue.number, job, "author replied"), surface: job.surface });
      else other.push(row("wait", issue.number, job, "waiting for the author"));
    } else if (job.stage === "needs-human") {
      if (job.pr !== null && input.prMerged(job)) reconcile.push(row("resume", issue.number, job, `PR #${job.pr} is merged: reconcile`));
      else other.push(row("wait", issue.number, job, job.pr === null ? "a person must decide" : `merge PR #${job.pr}, or run job feedback or job reject`));
    } else if (isTerminal(job.stage)) {
      other.push(row("skip", issue.number, job, job.stage));
    } else {
      if (awaitsPersonToMerge(job, config) && input.prMerged(job)) {
        reconcile.push(row("resume", issue.number, job, `PR #${job.pr} is merged: reconcile`));
        continue;
      }
      const why = blockedReason(job, roles, config);
      if (why !== null) other.push(row("wait", issue.number, job, why));
      else running.push(row("resume", issue.number, job, job.stage === "approve" && isApproved(job) ? `approved: run job merge (round ${job.round})` : `round ${job.round}`));
    }
  }
  // A job whose issue left the list is not started, though it still holds its slot until it finishes. The
  // one exception: a person merged its PR, and `Closes #n` closed the issue with it. Only `job reconcile`
  // can finish that job, so it is planned from the job, not from the issue.
  for (const job of input.jobs) {
    if (listed.has(job.issue)) continue;
    const parkedOnPr = job.stage === "needs-human" || awaitsPersonToMerge(job, config);
    if (parkedOnPr && job.pr !== null && input.prMerged(job)) {
      reconcile.push(row("resume", job.issue, job, `PR #${job.pr} is merged: reconcile`));
    } else if (isRunningStage(job.stage)) {
      other.push(row("skip", job.issue, job, `issue is closed or no longer labelled ${config.queueLabel}`));
    }
  }

  // Jobs already running hold their slots first; if the limit was lowered, the surplus waits its turn.
  const rows: Row[] = [];
  let used = 0;
  for (const r of running) {
    if (used < config.concurrency) { rows.push(r); used++; }
    else rows.push({ ...r, action: "hold", note: `concurrency ${config.concurrency} reached` });
  }
  const exclusive = new Set(holders.filter((j) => config.exclusiveSurfaces.includes(j.surface)).map((j) => j.surface));
  used = Math.min(holders.length, config.concurrency);
  for (const c of candidates) {
    if (c.surface !== null && exclusive.has(c.surface)) {
      rows.push({ ...c.row, action: "hold", note: `surface ${c.surface} is exclusive and already running` });
    } else if (used >= config.concurrency) {
      rows.push({ ...c.row, action: "hold", note: `concurrency ${config.concurrency} reached` });
    } else {
      rows.push(c.row);
      used++;
      if (c.surface !== null && config.exclusiveSurfaces.includes(c.surface)) exclusive.add(c.surface);
    }
  }
  return [...rows, ...reconcile, ...other];
}

/** One tab-separated line. A title is the author's text: its whitespace is flattened so it cannot add columns or lines. */
export const formatRow = (r: Row): string => [r.action, r.issue, r.job, r.stage, r.note.replace(/\s+/g, " ").trim()].join("\t");
