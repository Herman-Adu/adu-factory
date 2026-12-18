// The one-line report of a job's latest step, printed from job.json so it cannot be misreported.
import type { Job } from "./schemas.ts";

const SINGLE = new Set(["intake", "builder", "approver"]);

/**
 * `<job> <step>: <VERDICT> -> <stage>` from the job's recorded verdicts. The step is the latest
 * recorded one; every reviewer of that run is on the line, in the order they were recorded. A job
 * with no verdict yet, or one that has merged, says what stage it is in and nothing more.
 */
export function reportLine(job: Job): string {
  const id = `issue-${job.issue}`;
  const last = job.verdicts.at(-1);
  if (job.stage === "merged") return `${id} merge: merged -> merged`;
  if (last === undefined) return `${id} no verdict recorded -> ${job.stage}`;
  if (SINGLE.has(last.agent)) {
    const risk = last.agent === "intake" && job.risk !== null ? ` (risk ${job.risk})` : "";
    return `${id} ${last.agent}: ${last.verdict}${risk} -> ${job.stage}`;
  }
  const run: string[] = [];
  for (let i = job.verdicts.length - 1; i >= 0 && !SINGLE.has(job.verdicts[i]!.agent) && job.verdicts[i]!.round === last.round; i--) {
    run.unshift(`${job.verdicts[i]!.agent} ${job.verdicts[i]!.verdict}`);
  }
  return `${id} review: ${run.join(", ")} -> ${job.stage}`;
}
