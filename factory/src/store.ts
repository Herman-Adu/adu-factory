// Job files. This module is the single writer of job.json: every other
// module asks for a change through it, and it validates before and after.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { readConfig, type ChainConfig } from "../../scripts/worktree/config.mjs";
import { verdictOf } from "./stages.ts";
import {
  CONFIG_SCHEMA_VERSION, JOB_SCHEMA_VERSION, ChecksSchema, ConfigSchema, JobSchema,
  type Checks, type Config, type Job,
} from "./schemas.ts";

/** The main checkout, wherever the command runs from (a worktree included). */
export function mainRoot(from: string = process.cwd()): string {
  if (process.env["FACTORY_ROOT"]) return path.resolve(process.env["FACTORY_ROOT"]);
  const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: from, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const abs = path.resolve(common);
  return path.basename(abs) === ".git" ? path.dirname(abs) : abs;
}

const readJson = (file: string): unknown => JSON.parse(fs.readFileSync(file, "utf8"));

/**
 * Protected in every repo, whatever its config.json lists: the worktree engine the factory runs and the config
 * holding the commands it runs. They sit outside `factory/**`, and a config.json is never overwritten by install, so an
 * older one does not list them. The starter does, because the intake agent reads that file itself.
 */
const ENGINE_PATHS = ["worktree.config.json", "scripts/worktree.mjs", "scripts/worktree/**"];

export function loadConfig(root: string): Config {
  const config = ConfigSchema.parse(readJson(path.join(root, "factory/config.json")));
  return { ...config, protectedPaths: [...new Set([...config.protectedPaths, ...ENGINE_PATHS])] };
}
export const loadChecks = (root: string): Checks => ChecksSchema.parse(readJson(path.join(root, "factory/checks.json")));
export const loadWorktreeConfig = (root: string): ChainConfig => readConfig(path.join(root, "worktree.config.json"));

/**
 * What is wrong with a project's existing config.json's version, or null. The file is the
 * project's own and never overwritten, so install must refuse an old one up front: the
 * refreshed spine cannot read it, and an unknown field would otherwise be silently dropped.
 * A missing file is fine (install writes the starter).
 */
export function configVersionProblem(file: string): string | null {
  if (!fs.existsSync(file)) return null;
  let version: unknown;
  try {
    version = (JSON.parse(fs.readFileSync(file, "utf8")) as { schemaVersion?: unknown } | null)?.schemaVersion;
  } catch {
    return `${file} is not valid JSON`;
  }
  if (version === CONFIG_SCHEMA_VERSION) return null;
  return (
    `${file} is schemaVersion ${JSON.stringify(version)}, but this template needs ${CONFIG_SCHEMA_VERSION}. ` +
    `Set "schemaVersion": ${CONFIG_SCHEMA_VERSION} and add "riskFloor" (surface to least risk, for example ` +
    `{"security": "high", "contract": "medium"}; {} for none), then re-run.`
  );
}

export const jobId = (issue: number) => `issue-${issue}`;
export const jobDir = (root: string, id: string) => path.join(root, "factory/jobs", id);
const jobFile = (root: string, id: string) => path.join(jobDir(root, id), "job.json");

export function readJob(root: string, id: string): Job {
  const file = jobFile(root, id);
  if (!fs.existsSync(file)) throw new Error(`no job ${id} (looked for ${file})`);
  return JobSchema.parse(migrateJob(readJson(file)));
}

/** Versions 2 -> 3 -> 4 only added optional fields. Version 5 made the one `surface` a list, and records each round's reviewers. */
export function migrateJob(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object") return raw;
  const { surface, ...rest } = raw as { schemaVersion?: unknown; surface?: unknown };
  if (rest.schemaVersion !== 2 && rest.schemaVersion !== 3 && rest.schemaVersion !== 4) return raw;
  return { ...rest, schemaVersion: JOB_SCHEMA_VERSION, surfaces: [surface], routes: [] };
}

export function listJobs(root: string): Job[] {
  const dir = path.join(root, "factory/jobs");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((d) => fs.existsSync(path.join(dir, d, "job.json")))
    .map((d) => readJob(root, d));
}

/**
 * Write-then-rename, so a kill mid-write leaves the previous file intact and
 * never a half-written one. A stray .tmp is ignored by readers.
 */
export function writeJob(root: string, job: Job): void {
  const valid = JobSchema.parse(job);
  const id = jobId(valid.issue);
  fs.mkdirSync(jobDir(root, id), { recursive: true });
  const tmp = writeTemp(jobFile(root, id), valid);
  fs.renameSync(tmp, jobFile(root, id));
  maybeCrash(valid.stage);
}

/**
 * A temp file no earlier process can have left behind: a fresh random name,
 * opened exclusively (`wx`), so it never reuses or truncates an existing file.
 * A PID-based name is not safe: a creator that dies after linking leaves its
 * temp hard-linked to job.json, and a later process with the same PID would
 * truncate the saved job through that link.
 */
function writeTemp(file: string, job: Job): string {
  const tmp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(job, null, 2)}\n`, { flag: "wx" });
  return tmp;
}

export const jobExists = (root: string, id: string): boolean => fs.existsSync(jobFile(root, id));

/** Thrown when a job is created over one that exists. Creating never replaces. */
export class JobExists extends Error {
  constructor(id: string, issue: number, stage: string | null) {
    super(
      `${id} already exists${stage ? ` (stage ${stage})` : " (its job.json cannot be read)"}; a job is created once. ` +
        (stage ? `Run \`job resume ${issue}\` to see what it needs next. ` : "") +
        `To start over on purpose, remove factory/jobs/${id} by hand.`,
    );
    this.name = "JobExists";
  }

  /** For a job already on disk: names its stage when the file reads, and still refuses when it does not. */
  static of(root: string, id: string, issue: number): JobExists {
    let stage: string | null = null;
    try { stage = readJob(root, id).stage; } catch { /* unreadable: refuse without a stage */ }
    return new JobExists(id, issue, stage);
  }
}

/**
 * Create-only: the only way a job comes into being. Writes a temp file, then
 * hard-links it into place, which fails if job.json exists, so two racing
 * creators cannot both win and an existing job is never replaced. Moves of an
 * existing job go through writeJob.
 */
export function createJob(root: string, job: Job): void {
  const valid = JobSchema.parse(job);
  const id = jobId(valid.issue);
  fs.mkdirSync(jobDir(root, id), { recursive: true });
  const file = jobFile(root, id);
  const tmp = writeTemp(file, valid);
  try {
    fs.linkSync(tmp, file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw JobExists.of(root, id, valid.issue);
    throw e;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  maybeCrash(valid.stage);
}

/**
 * Test hook: FACTORY_CRASH_AFTER=<stage> kills the process the moment a job is
 * persisted in that stage, so acceptance can prove resume-from-files works.
 */
function maybeCrash(stage: string): void {
  if (process.env["FACTORY_CRASH_AFTER"] === stage) {
    console.error(`factory: FACTORY_CRASH_AFTER=${stage}, dying now`);
    process.exit(86);
  }
}

export function newJob(issue: number, surfaces: string[], now: Date, by: string): Job {
  const at = now.toISOString();
  return JobSchema.parse({
    schemaVersion: JOB_SCHEMA_VERSION, issue, stage: "queued", round: 1, budgetStart: 1, surfaces, risk: null, routes: [],
    history: [{ stage: "queued", at, by }], gate: null, verdicts: [], pr: null,
    timings: { startedAt: at, updatedAt: at, finishedAt: null },
  });
}

/** What the orchestrator should do next for a job found on disk. In-flight stages restart. */
export function nextAction(job: Job): string {
  switch (job.stage) {
    // `job intake` only creates a job and now refuses an existing one; a queued job moves on by advance.
    case "queued": return `run: job advance ${job.issue} intake`;
    case "intake": return "run the intake agent";
    case "build": return `run the builder: node factory/bin/job.ts build-run ${job.issue} (round ${job.round})`;
    case "gate": return job.gate && job.gate.round === job.round ? "advance on the recorded gate result" : "run the gate";
    case "review": return "run the routed reviewers";
    case "approve":
      switch (verdictOf(job, "approver")) {
        case "APPROVE": return `approved: node factory/bin/job.ts merge ${job.issue} (autoMerge on, with a check marked as the tests), or merge the PR by hand and run job reconcile ${job.issue}`;
        default: return `run the approver: node factory/bin/job.ts approve-run ${job.issue}`;
      }
    case "merging": return `re-run the pre-merge gate, then merge: node factory/bin/job.ts merge ${job.issue}`;
    case "needs-info": return "wait for the author, then back to intake";
    case "needs-human": return "wait for a human: merge the PR, or comment to send it back to build";
    case "merged": return "done";
    case "rejected": return "done";
  }
}
