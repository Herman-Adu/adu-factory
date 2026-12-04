// One live intake run: launch the agent, accept or refuse its result, record the verdict and its
// cost, move the job, post the comment. Process spawning and GitHub are injected, so the whole
// join is testable with a fake `claude`. Fail closed: a run that is not accepted records nothing
// and leaves the job in intake.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadAgents } from "./agents.ts";
import { postIntakeComment } from "./intake-comment.ts";
import { agentsJson, intakeArgs, intakePrompt, lastResult } from "./intake-launch.ts";
import { recordIntake, writeAgentInput, type Decision, type IntakeResult } from "./intake-result.ts";
import type { IssueFacts } from "./intake.ts";
import { launchAgent } from "./launch.ts";
import type { Config, Stage, Verdict } from "./schemas.ts";
import { transition } from "./stages.ts";
import { jobId, readJob, writeJob } from "./store.ts";

export interface IntakeRunDeps {
  /** `claude --version` stdout, or null when it cannot run. */
  readVersion: () => string | null;
  /** Runs `claude` with these args, the prompt on stdin; returns its stdout, or null when it could not run or timed out. */
  runClaude: (args: string[], prompt: string) => string | null;
  /** Posts a comment on the ticket. */
  postComment: (body: string) => void;
}

export type IntakeRunResult =
  | { ok: true; decision: Decision; result: IntakeResult; stage: Stage; commented: boolean; why: string | null }
  | { ok: false; reason: string };

const NEXT: Partial<Record<Verdict, Stage>> = { PROCEED: "build", "NEEDS-INFO": "needs-info", REJECT: "rejected" };

export function runIntake(
  root: string, issue: IssueFacts, parentBody: string | null, config: Config, deps: IntakeRunDeps, now: Date,
): IntakeRunResult {
  const n = issue.number;
  const job = readJob(root, jobId(n));
  if (job.stage !== "intake") return { ok: false, reason: `the job is in ${job.stage}, not intake` };
  const agent = loadAgents(path.join(root, "factory/agents")).find((a) => a.name === "intake");
  if (!agent) return { ok: false, reason: "no intake agent in factory/agents" };

  const work = fs.mkdtempSync(path.join(os.tmpdir(), "intake-run-"));
  try {
    const agentsFile = path.join(work, "agents.json");
    fs.writeFileSync(agentsFile, agentsJson(agent, config));
    const inputFile = writeAgentInput(root, issue, parentBody);
    const args = intakeArgs({ agent, config, agentsFile, jobDir: path.dirname(inputFile) });
    let stdout: string | null = null;
    const gate = launchAgent({ readVersion: deps.readVersion, spawn: () => { stdout = deps.runClaude(args, intakePrompt(inputFile)); return { exitCode: 0 }; } });
    if (!gate.launched) return { ok: false, reason: gate.message };

    const run = stdout === null ? { unreadable: "claude did not run to completion (spawn failure or timeout)" } : lastResult(stdout);
    const r = recordIntake(root, n, run, config, now);
    if (!r.recorded) return { ok: false, reason: r.reason };

    // The verdict is on the job; move the stage with it, then post. A failed post cannot lose either.
    const moved = transition(readJob(root, jobId(n)), NEXT[r.decision.verdict] ?? "intake", config, "intake", now);
    writeJob(root, moved);
    const c = postIntakeComment(root, n, r.verdictIndex, r.decision, r.result, deps.postComment, now);
    return { ok: true, decision: r.decision, result: r.result, stage: moved.stage, commented: c.posted, why: c.posted ? null : c.why };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
