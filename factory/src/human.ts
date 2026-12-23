// The human loop of the spine: a person sends a parked job back to build, or ends it. Pure of the
// network: the GitHub side effects of a rejection are passed in, so tests stub them.
import fs from "node:fs";
import path from "node:path";

import type { Role } from "./agents.ts";
import { attempt } from "./attempt.ts";
import { slotRefusal } from "./queue.ts";
import type { Config, Job } from "./schemas.ts";
import { IllegalMove, transition } from "./stages.ts";
import { jobDir, jobId, listJobs, readJob, writeJob } from "./store.ts";

export const REJECTION_FILE = "rejection.md";
const FEEDBACK = /^feedback-(\d+)\.md$/;

/** What people said when sending this job back, oldest first. */
export const personFeedback = (dir: string): string[] =>
  fs.readdirSync(dir).flatMap((f) => { const k = FEEDBACK.exec(f)?.[1]; return k === undefined ? [] : [{ f, k: Number(k) }]; })
    .sort((a, b) => a.k - b.k).map(({ f }) => path.join(dir, f));

/**
 * Holds what people said while an agent that can write to the job folder runs. The returned check puts any changed
 * file back, keeps the agent's version as `tampered-<n>-<name>`, and returns the names: an agent must not overrule its
 * own reviewer in a person's voice.
 */
export function guardFeedback(dir: string): () => string[] {
  const read = () => new Map(personFeedback(dir).map((f) => [path.basename(f), fs.readFileSync(f, "utf8")]));
  const before = read();
  return () => {
    const after = read();
    const touched = [...new Set([...before.keys(), ...after.keys()])].filter((f) => before.get(f) !== after.get(f));
    for (const f of touched) {
      let n = 1;
      while (fs.existsSync(path.join(dir, `tampered-${n}-${f}`))) n++; // an earlier attempt's evidence is kept too
      if (after.has(f)) fs.renameSync(path.join(dir, f), path.join(dir, `tampered-${n}-${f}`));
      const real = before.get(f);
      if (real !== undefined) fs.writeFileSync(path.join(dir, f), real);
    }
    return touched;
  };
}

/** A note a person left on a job: who, when, and their words. */
const note = (title: string, by: string, now: Date, text: string) => `# ${title}\n\nBy: ${by}\nAt: ${now.toISOString()}\n\n${text.trim()}\n`;

/** `needs-human` -> `build`. The text is saved as the next `feedback-<k>.md`; every refusal comes before any write. */
export function feedback(root: string, issue: number, text: string, by: string, config: Config, roles: ReadonlySet<Role>, now: Date): Job {
  const job = readJob(root, jobId(issue));
  if (job.stage !== "needs-human") throw new IllegalMove(job.stage, "build", `feedback is for a job in needs-human, this one is ${job.stage}`);
  if (text.trim() === "") throw new IllegalMove(job.stage, "build", "feedback text is required (give it on stdin)");
  const full = slotRefusal(job.stage, "build", listJobs(root), roles, config);
  if (full !== null) throw new IllegalMove(job.stage, "build", full);
  const next = transition(job, "build", config, by, now);

  const dir = jobDir(root, jobId(issue));
  const k = Math.max(0, ...fs.readdirSync(dir).map((f) => Number(FEEDBACK.exec(f)?.[1] ?? 0))) + 1;
  // `wx`: a numbered file is never overwritten. The note first, then the move, so a job in build always has its feedback.
  fs.writeFileSync(path.join(dir, `feedback-${k}.md`), note(`Feedback ${k}`, by, now, text), { flag: "wx" });
  writeJob(root, next);
  return next;
}

/** What a rejection does on the git host. Injected so tests stub it. */
export interface RejectGithub {
  postComment(body: string): void;
  closePr(pr: number): void;
  /** Takes a label off the issue. A label the issue does not carry is not an error. */
  removeLabel(label: string): void;
  /** Removes the job's worktree and branches. Returns the problems, never throws. */
  cleanup(issue: number): string[];
}

export interface Rejected {
  job: Job;
  /** Side effects that failed. The job is rejected regardless; these are for the person to finish by hand. */
  problems: string[];
}

/** `needs-info` or `needs-human` -> `rejected`, for a reason. The job is moved first, then GitHub is told. */
export function rejectJob(root: string, issue: number, reason: string, by: string, config: Config, github: RejectGithub, now: Date): Rejected {
  const why = reason.trim();
  const job = transition(readJob(root, jobId(issue)), "rejected", config, by, now, { reason: why });
  fs.writeFileSync(path.join(jobDir(root, jobId(issue)), REJECTION_FILE), note("Rejected", by, now, why));
  writeJob(root, job);

  const problems: string[] = [];
  attempt(problems, `could not post the reason on #${issue}`, () => github.postComment(`Rejected by ${by}.\n\n${why}\n\nThis issue is left open: close it as not planned if it should not come back.`));
  const pr = job.pr;
  if (pr !== null) attempt(problems, `could not close PR #${pr}`, () => github.closePr(pr));
  for (const label of [config.queueLabel, ...config.waitingLabels]) attempt(problems, `could not remove the ${label} label from #${issue}`, () => github.removeLabel(label));
  problems.push(...github.cleanup(issue));
  return { job, problems };
}

/** What an answer to a `needs-info` question does on the git host. Injected so tests stub it. */
export interface AnswerGithub {
  postComment(body: string): void;
}

/**
 * Posts a person's answer on the issue. The job stays in `needs-info`: the queue sees a person's comment after
 * the question and hands out `resume`, so the move back to intake is the queue's, under its slot rule.
 * Every refusal comes before the post.
 */
export function answerJob(root: string, issue: number, text: string, by: string, github: AnswerGithub): Job {
  const job = readJob(root, jobId(issue));
  if (job.stage !== "needs-info") throw new IllegalMove(job.stage, "intake", `an answer is for a job in needs-info, this one is ${job.stage}`);
  if (text.trim() === "") throw new IllegalMove(job.stage, "intake", "answer text is required (give it on stdin)");
  github.postComment(`Answer from ${by}:\n\n${text.trim()}`);
  return job;
}

export interface NewIssue {
  title: string;
  body: string;
  labels: string[];
}

/** A new feature as the person said it: first line the title, the rest the body, labelled for the queue and one surface. */
export function newIssue(text: string, surface: string, config: Config): NewIssue {
  const [first = "", ...rest] = text.trim().split(/\r?\n/);
  const title = first.trim();
  if (title === "") throw new Error("a title is required: the first line of stdin");
  if (!config.surfaces.includes(surface)) throw new Error(`surface ${surface} is not one of ${config.surfaces.join(", ")}`);
  return { title, body: rest.join("\n").trim(), labels: [config.queueLabel, `surface:${surface}`] };
}
