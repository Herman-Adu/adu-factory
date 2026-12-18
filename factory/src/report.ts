// The one-line report of a job's latest step, printed from job.json so it cannot be misreported.
import type { Job } from "./schemas.ts";
import { jobId } from "./store.ts";

const SINGLE_AGENT_STEPS = new Set(["intake", "builder", "approver"]);

/**
 * `<job> <step>: <VERDICT> -> <stage>` from the job's recorded verdicts. The step is the latest
 * recorded one; every reviewer of that run is on the line, in the order they were recorded. A job
 * with no verdict yet, or one that has merged, says what stage it is in and nothing more.
 */
export function reportLine(job: Job): string {
  const id = jobId(job.issue);
  // The gate records no verdict: a job that left it was moved by the orchestrator on the gate's exit code.
  if (job.history.length >= 2 && job.history.at(-2)!.stage === "gate") {
    return `${id} gate: ${job.stage === "review" ? "PASS" : "FAIL"} -> ${job.stage}`;
  }
  const last = job.verdicts.at(-1);
  if (job.stage === "merged") return `${id} merge: merged -> merged`;
  if (last === undefined) return `${id} no verdict recorded -> ${job.stage}`;
  if (SINGLE_AGENT_STEPS.has(last.agent)) {
    const risk = last.agent === "intake" && job.risk !== null ? ` (risk ${job.risk})` : "";
    return `${id} ${last.agent}: ${last.verdict}${risk} -> ${job.stage}`;
  }
  const run: string[] = [];
  for (let i = job.verdicts.length - 1; i >= 0 && !SINGLE_AGENT_STEPS.has(job.verdicts[i]!.agent) && job.verdicts[i]!.round === last.round; i--) {
    run.unshift(`${job.verdicts[i]!.agent} ${job.verdicts[i]!.verdict}`);
  }
  return `${id} review: ${run.join(", ")} -> ${job.stage}`;
}
