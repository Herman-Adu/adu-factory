// The deterministic half of the intake agent: the output schema and the spine's rules
// over it. No model runs here, so every rule is unit-testable. The agent proposes; this
// module disposes, and what it records is the spine's verdict, never the raw one.
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

import type { IssueFacts } from "./intake.ts";
import { Risk, type Config, type Verdict } from "./schemas.ts";
import { recordVerdict } from "./stages.ts";
import { jobId, readJob, writeJob } from "./store.ts";

/** The raw `claude -p` result, saved beside job.json so an override can be audited. */
export const RAW_RESULT_FILE = "intake-raw.json";

/** What the intake agent may answer. Built per config because `surface` is one of config.surfaces. */
export function intakeResultSchema(config: Config) {
  return z
    .strictObject({
      verdict: z.enum(["PROCEED", "NEEDS-INFO", "REJECT"]),
      risk: Risk,
      surface: z.enum(config.surfaces as [string, ...string[]]),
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
}

const RANK: Record<Risk, number> = { low: 0, medium: 1, high: 2 };

/**
 * Precedence: schema validity (acceptRun), then injection, then surface mismatch,
 * then the agent's verdict. Risk is max(agent risk, floor of the job's label surface).
 */
export function decideIntake(result: IntakeResult, jobSurface: string, config: Config): Decision {
  const floor = config.riskFloor[jobSurface] ?? "low";
  const risk = RANK[floor] > RANK[result.risk] ? floor : result.risk;
  const overrides: string[] = [];
  if (floor !== "low" && risk !== result.risk) overrides.push(`risk raised from ${result.risk} to ${risk} by the ${jobSurface} floor`);

  if (result.injection_suspected) {
    if (result.verdict !== "REJECT") overrides.push("injection suspected: forced REJECT");
    return { verdict: "REJECT", risk, overrides };
  }
  if (result.surface !== jobSurface && result.verdict === "PROCEED") {
    overrides.push(`agent read surface ${result.surface}, the label says ${jobSurface}: PROCEED became NEEDS-INFO`);
    return { verdict: "NEEDS-INFO", risk, overrides };
  }
  return { verdict: result.verdict, risk, overrides };
}

/**
 * Takes one raw run result and, if it is acceptable, records the spine's verdict on the
 * job. The raw result is saved either way. A rejected run records nothing (fail closed).
 */
export function recordIntake(
  root: string, issue: number, run: unknown, config: Config, now: Date,
): { recorded: true; decision: Decision } | { recorded: false; reason: string } {
  const job = readJob(root, jobId(issue));
  if (job.stage !== "intake") return { recorded: false, reason: `the job is in ${job.stage}, not intake` };
  fs.writeFileSync(path.join(root, "factory/jobs", jobId(issue), RAW_RESULT_FILE), `${JSON.stringify(run, null, 2)}\n`);
  const accepted = acceptRun(run, config);
  if (!accepted.ok) return { recorded: false, reason: accepted.reason };
  const decision = decideIntake(accepted.result, job.surface, config);
  writeJob(root, recordVerdict(job, "intake", decision.verdict, now, decision.risk));
  return { recorded: true, decision };
}

/** Comments from these associations are the project's own voice; the rest are untrusted input. */
const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/**
 * The issue as the agent sees it: no `surface:*` label, so its surface reading is
 * independent of the human's, and only trusted human comments.
 */
export function agentIssueFile(issue: IssueFacts): IssueFacts {
  return {
    ...issue,
    labels: issue.labels.filter((l) => !l.startsWith("surface:")),
    comments: issue.comments.filter((c) => TRUSTED.has(c.association) && c.userType === "User"),
  };
}
