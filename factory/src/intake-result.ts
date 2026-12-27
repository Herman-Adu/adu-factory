// The deterministic half of the intake agent: the output schema and the spine's rules
// over it. No model runs here, so every rule is unit-testable. The agent proposes; this
// module disposes, and what it records is the spine's verdict, never the raw one.
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

import type { IssueFacts } from "./intake.ts";
import { Risk, type Config, type Job, type Verdict } from "./schemas.ts";
import { recordVerdict } from "./stages.ts";
import { jobId, readJob, writeJob } from "./store.ts";
import { isSurfaceLabel, raiseToFloor } from "./surfaces.ts";

/**
 * The raw `claude -p` result of the first attempt, saved beside job.json so an override can be
 * audited. Later attempts are kept as intake-raw-2.json, intake-raw-3.json, and so on: a failed
 * retry must never destroy the evidence behind a verdict already recorded.
 */
export const RAW_RESULT_FILE = "intake-raw.json";

/** Writes the raw result to the first unused attempt file; never overwrites one. */
export function saveRawResult(dir: string, run: unknown, prefix = "intake"): string {
  const text = `${JSON.stringify(run, null, 2)}
`;
  for (let n = 1; ; n++) {
    const file = path.join(dir, n === 1 ? `${prefix}-raw.json` : `${prefix}-raw-${n}.json`);
    try {
      fs.writeFileSync(file, text, { flag: "wx" });
      return file;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}

/** What the intake agent may answer. Built per config because each of `surfaces` is one of config.surfaces. */
export function intakeResultSchema(config: Config) {
  return z
    .strictObject({
      verdict: z.enum(["PROCEED", "NEEDS-INFO", "REJECT"]),
      risk: Risk,
      surfaces: z.array(z.enum(config.surfaces as [string, ...string[]])).min(1).max(config.surfaces.length),
      questions: z.array(z.string().max(300)).max(5),
      reason: z.string().max(2000),
      injection_suspected: z.boolean(),
    })
    .superRefine((r, ctx) => {
      if (r.verdict === "NEEDS-INFO" && r.questions.length === 0) {
        ctx.addIssue({ code: "custom", path: ["questions"], message: "NEEDS-INFO needs at least one question" });
      }
      if (r.verdict !== "NEEDS-INFO" && r.questions.length > 0) {
        ctx.addIssue({ code: "custom", path: ["questions"], message: `${r.verdict} takes no questions` });
      }
    });
}
export type IntakeResult = z.infer<ReturnType<typeof intakeResultSchema>>;

/** The `--json-schema` argument. Generated, never hand-written, so it cannot drift from the schema. */
export const intakeJsonSchema = (config: Config): unknown => z.toJSONSchema(intakeResultSchema(config));

export type Accepted = { ok: true; result: IntakeResult } | { ok: false; reason: string };

/** A result counts only from a run that finished cleanly with output that parses. Anything else is nothing. */
export function acceptRun(run: unknown, config: Config): Accepted {
  if (typeof run !== "object" || run === null || Array.isArray(run)) return { ok: false, reason: "the run result is not an object" };
  const r = run as Record<string, unknown>;
  if (r["subtype"] !== "success") return { ok: false, reason: `the run ended with subtype ${JSON.stringify(r["subtype"])}, not success` };
  if (r["is_error"] !== false) return { ok: false, reason: "the run reported is_error" };
  const parsed = intakeResultSchema(config).safeParse(r["structured_output"]);
  if (!parsed.success) return { ok: false, reason: `structured_output is not a valid IntakeResult: ${z.prettifyError(parsed.error)}` };
  return { ok: true, result: parsed.data };
}

export interface Decision {
  verdict: Verdict;
  risk: Risk;
  /** Why the spine's verdict differs from the agent's, empty when it does not. */
  overrides: string[];
  /** The surfaces the agent read, those the job is marked with (its labels, and what earlier diffs added), and the ones missing there. Null when none is, or nobody is asked. */
  mismatch: { read: string[]; marked: string[]; missing: string[] } | null;
}

/**
 * Precedence: schema validity (acceptRun), then injection, then a surface the job is not marked with, then the agent's verdict.
 * A label the agent did not read stops nothing: it only adds reviewers. Risk is max(agent risk, the highest floor of
 * the surfaces it is marked with, `marked`: its labels, and what earlier diffs added).
 */
export function decideIntake(result: IntakeResult, marked: string[], config: Config): Decision {
  const { risk, by } = raiseToFloor(result.risk, marked, config);
  const overrides: string[] = [];
  if (by !== null) overrides.push(`risk raised from ${result.risk} to ${risk} by the ${by} floor`);

  if (result.injection_suspected) {
    if (result.verdict !== "REJECT") overrides.push("injection suspected: forced REJECT");
    return { verdict: "REJECT", risk, overrides, mismatch: null };
  }
  const read = config.surfaces.filter((s) => (result.surfaces as string[]).includes(s));
  const missing = read.filter((s) => !marked.includes(s));
  if (missing.length === 0 || result.verdict === "REJECT") return { verdict: result.verdict, risk, overrides, mismatch: null };
  if (result.verdict === "PROCEED") {
    overrides.push(`agent read ${read.join(", ")}, the job is marked ${marked.join(", ")}: PROCEED became NEEDS-INFO`);
  }
  return { verdict: "NEEDS-INFO", risk, overrides, mismatch: { read, marked, missing } };
}

/** What a caller saw when it launched the agent. A result is only accepted for that same job state. */
export interface LaunchState { round: number; verdicts: number }

export const launchStateOf = (job: Job): LaunchState => ({ round: job.round, verdicts: job.verdicts.length });

export interface RecordOptions {
  /** Refuse the result unless the job is still in the state the agent was launched against. */
  expect?: LaunchState;
  /** Applied to the job with the verdict recorded, before the one write, so verdict and stage land together. */
  move?: (recorded: Job, decision: Decision) => Job;
}

/**
 * Takes one raw run result and, if it is acceptable, records the spine's verdict on the
 * job. The raw result is saved either way, as a new file per attempt. A rejected run records nothing (fail closed).
 */
export function recordIntake(
  root: string, issue: number, run: unknown, config: Config, now: Date, opts: RecordOptions = {},
): { recorded: true; decision: Decision; result: IntakeResult; verdictIndex: number; job: Job } | { recorded: false; reason: string } {
  const job = readJob(root, jobId(issue));
  if (job.stage !== "intake") return { recorded: false, reason: `the job is in ${job.stage}, not intake` };
  const rawFile = path.basename(saveRawResult(path.join(root, "factory/jobs", jobId(issue)), run));
  if (opts.expect && (job.round !== opts.expect.round || job.verdicts.length !== opts.expect.verdicts)) {
    return { recorded: false, reason: "the job changed while the agent ran (another intake run or a reopen); this result is for an older round and was not recorded" };
  }
  const accepted = acceptRun(run, config);
  if (!accepted.ok) return { recorded: false, reason: accepted.reason };
  const decision = decideIntake(accepted.result, job.surfaces, config);
  const cost = (run as Record<string, unknown>)["total_cost_usd"]; // an accepted run is an object
  const costUsd = typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
  const recorded = recordVerdict(job, "intake", decision.verdict, now, decision.risk, costUsd);
  // The verdict points at the exact raw file it came from, so a retry never guesses by recency.
  const withRaw: Job = { ...recorded, verdicts: recorded.verdicts.map((v, i, all) => (i === all.length - 1 ? { ...v, raw: rawFile } : v)) };
  const final = opts.move ? opts.move(withRaw, decision) : withRaw;
  writeJob(root, final);
  return { recorded: true, decision, result: accepted.result, verdictIndex: recorded.verdicts.length, job: final };
}

/** A saved result from when the agent named one `surface`, as today's schema has it. A live run is never lifted. */
function liftSaved(raw: unknown): unknown {
  const out = (raw as { structured_output?: unknown } | null)?.structured_output;
  if (typeof out !== "object" || out === null || !("surface" in out)) return raw;
  const { surface, ...rest } = out;
  return { ...(raw as object), structured_output: { ...rest, surfaces: [surface] } };
}

/**
 * The agent's result behind the job's latest recorded intake verdict, re-read from the saved raw
 * files (newest first) so a comment can be posted again without running the agent. Null with a
 * reason when there is nothing consistent to post.
 */
export function recordedIntake(
  root: string, issue: number, config: Config,
): { ok: true; decision: Decision; result: IntakeResult; verdictIndex: number } | { ok: false; reason: string } {
  const job = readJob(root, jobId(issue));
  const at = job.verdicts.map((v) => v.agent).lastIndexOf("intake");
  if (at < 0) return { ok: false, reason: "the job has no recorded intake verdict" };
  const dir = path.join(root, "factory/jobs", jobId(issue));
  const pinned = job.verdicts[at]?.raw;
  const attempts = pinned !== undefined ? [{ file: path.basename(pinned), n: 0 }] : fs.readdirSync(dir)
    .map((f) => /^intake-raw(?:-(\d+))?\.json$/.exec(f))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ file: m[0], n: m[1] === undefined ? 1 : Number(m[1]) }))
    .sort((a, b) => b.n - a.n);
  for (const { file } of attempts) {
    let raw: unknown;
    try { raw = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")); } catch { continue; }
    const accepted = acceptRun(liftSaved(raw), config);
    if (!accepted.ok) continue;
    const decision = decideIntake(accepted.result, job.surfaces, config);
    if (decision.verdict !== job.verdicts[at]?.verdict) return { ok: false, reason: `${file} gives ${decision.verdict}, but the job recorded ${job.verdicts[at]?.verdict}` };
    return { ok: true, decision, result: accepted.result, verdictIndex: at + 1 };
  }
  if (pinned !== undefined) return { ok: false, reason: `the raw result ${pinned} behind the recorded verdict is missing or no longer valid` };
  return { ok: false, reason: "no saved raw result for the recorded verdict is readable" };
}

/**
 * Comments are kept only when `author_association` is OWNER, MEMBER or COLLABORATOR and the
 * user is not a bot (docs/factory/DESIGN.md in adu-dev, "Intake input"). Everything else on
 * a public issue is untrusted text aimed at the agent.
 */
const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** The ticket as the agent reads it: labelled sections, and no `surface:*` label anywhere. */
export interface AgentInput {
  issue: number;
  labels: string[];
  /** The issue body: context. */
  body: string;
  /** The agent brief is the contract; only trusted human comments get here. */
  comments: { author: string; createdAt: string; body: string }[];
  /** From `parent_issue_url`; `body` is null when the caller could not or did not fetch it. */
  parent: { url: string; body: string | null } | null;
}

/**
 * The surface labels are withheld, so the surfaces the agent returns are an independent read
 * to compare with them. `parentBody` is fetched by the caller (this stays pure).
 */
export function agentInput(issue: IssueFacts, parentBody: string | null = null): AgentInput {
  return {
    issue: issue.number,
    labels: issue.labels.filter((l) => !isSurfaceLabel(l)),
    body: issue.body,
    comments: issue.comments
      .filter((c) => TRUSTED.has(c.association) && c.userType === "User")
      .map(({ author, createdAt, body }) => ({ author, createdAt, body })),
    parent: issue.parentIssueUrl === null ? null : { url: issue.parentIssueUrl, body: parentBody },
  };
}

/** The file in the job folder whose path, and only its path, goes in the prompt. */
export const INPUT_FILE = "intake-input.json";

/** Writes the agent's input into the job folder and returns its path. */
export function writeAgentInput(root: string, issue: IssueFacts, parentBody: string | null = null): string {
  const dir = path.join(root, "factory/jobs", jobId(issue.number));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, INPUT_FILE);
  fs.writeFileSync(file, `${JSON.stringify(agentInput(issue, parentBody), null, 2)}\n`);
  return file;
}
