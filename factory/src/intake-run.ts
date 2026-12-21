// One live intake run: launch the agent, accept or refuse its result, record the verdict and its
// cost, move the job, post the comment. Process spawning and GitHub are injected, so the whole
// join is testable with a fake `claude`. Fail closed: a run that is not accepted records nothing
// and leaves the job in intake.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadAgents } from "./agents.ts";
import { postIntakeComment, type Posted } from "./intake-comment.ts";
import { agentsJson, intakeArgs, intakePrompt, lastResult } from "./intake-launch.ts";
import { launchStateOf, recordedIntake, recordIntake, writeAgentInput, type Decision, type IntakeResult } from "./intake-result.ts";
import { surfaceOf, type IssueFacts } from "./intake.ts";
import { launchAgent } from "./launch.ts";
import { acquireLock } from "./lock.ts";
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
  /**
   * The time now, read once, after the agent returns: the verdict, the stage move and the comment
   * marker are stamped with it. Required, so a caller that forgets it does not compile (#156).
   */
  clock: () => Date;
}

export type IntakeRunResult =
  | { ok: true; decision: Decision; result: IntakeResult; stage: Stage; commented: boolean; why: string | null }
  | { ok: false; reason: string };

const NEXT: Partial<Record<Verdict, Stage>> = { PROCEED: "build", "NEEDS-INFO": "needs-info", REJECT: "rejected" };

export function runIntake(
  root: string, issue: IssueFacts, parentBody: string | null, config: Config, deps: IntakeRunDeps, now: Date,
): IntakeRunResult {
  const n = issue.number;
  const agent = loadAgents(path.join(root, "factory/agents")).find((a) => a.name === "intake");
  if (!agent) return { ok: false, reason: "no intake agent in factory/agents" };

  // One intake run per job at a time, from launch to the committed verdict. Exclusive create, so two
  // processes cannot both hold it; a crash leaves it behind, and the next run takes it over once its owner is gone (src/lock.ts).
  const lock = path.join(root, "factory/jobs", jobId(n), "intake.lock");
  const held = acquireLock(lock, now);
  if (held !== null) return { ok: false, reason: held };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "intake-run-"));
  try {
    // Read the job only now, under the lock: another run may have finished while we waited, and a
    // snapshot taken earlier would be written back over its verdict, cost and history.
    const job = readJob(root, jobId(n));
    if (job.stage !== "intake") return { ok: false, reason: `the job is in ${job.stage}, not intake` };
    const launched = launchStateOf(job);
    // The label may have been corrected since the job was created (that is what a mismatch asks
    // for), so the comparison, risk floors and reviewer routing use the ticket's current surface.
    const labelled = issue.labels.filter((l) => l.startsWith("surface:"));
    const current = labelled.length === 1 ? surfaceOf(labelled) : null;
    if (current === null || !config.surfaces.includes(current)) {
      return { ok: false, reason: `needs exactly one valid surface:* label (one of ${config.surfaces.join(", ")}), found ${labelled.length === 0 ? "none" : labelled.join(", ")}` };
    }
    if (current !== job.surface) writeJob(root, { ...job, surface: current });

    const agentsFile = path.join(work, "agents.json");
    fs.writeFileSync(agentsFile, agentsJson(agent, config));
    const inputFile = writeAgentInput(root, issue, parentBody);
    const args = intakeArgs({ agent, config, agentsFile, jobDir: path.dirname(inputFile) });
    let stdout: string | null = null;
    const gate = launchAgent({ readVersion: deps.readVersion, spawn: () => { stdout = deps.runClaude(args, intakePrompt(inputFile)); return { exitCode: 0 }; } });
    if (!gate.launched) return { ok: false, reason: gate.message };
    // `now` is from before the agent ran and may be minutes old: it dates the lock, nothing else.
    const returnedAt = deps.clock();

    const run = stdout === null ? { unreadable: "claude did not run to completion (spawn failure or timeout)" } : lastResult(stdout);
    // Verdict and stage are one write, and only for the round the agent was launched against.
    const r = recordIntake(root, n, run, config, returnedAt, {
      expect: launched,
      move: (recorded, decision) => transition(recorded, NEXT[decision.verdict] ?? "intake", config, "intake", returnedAt),
    });
    if (!r.recorded) return { ok: false, reason: r.reason };

    // The verdict and stage are on the job; now post. A failed post cannot lose either.
    const c = postIntakeComment(root, n, r.verdictIndex, r.decision, r.result, deps.postComment, returnedAt);
    return { ok: true, decision: r.decision, result: r.result, stage: r.job.stage, commented: c.posted, why: c.posted ? null : c.why };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(lock, { force: true });
  }
}

/**
 * Post-only retry: re-posts the comment for the job's recorded intake verdict from its saved raw
 * result. Never runs the agent, never changes the stage, so it works on needs-info and rejected
 * jobs. The once-only marker still applies: delete the marker the failed post named, then run this.
 */
export function postRecordedIntake(root: string, issue: number, config: Config, post: (body: string) => void, now: Date): Posted | { posted: false; why: string } {
  const r = recordedIntake(root, issue, config);
  if (!r.ok) return { posted: false, why: r.reason };
  return postIntakeComment(root, issue, r.verdictIndex, r.decision, r.result, post, now);
}
