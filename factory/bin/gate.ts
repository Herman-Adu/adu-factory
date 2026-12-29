// bin/gate <issue> <worktree> [--phase pre-review|pre-merge]
//
// Runs the MAIN checkout's checks.json on the job's branch, in a sandbox, and records
// the result on the job. Exit 0 pass, 1 fail, 2 usage, 3 the checks did not run: nothing is recorded.
import { gitWithoutHooks } from "../../scripts/worktree/git.mjs";
import { openCheckBox } from "../src/check-box.ts";
import { runGate, withGateLock, writeGateReport } from "../src/gate.ts";
import { jobSandbox } from "../src/job-sandbox.ts";
import { realSbx } from "../src/sandbox.ts";
import { recordGate } from "../src/stages.ts";
import { jobDir, jobId, loadChecks, loadConfig, loadWorktreeConfig, mainRoot, readJob, writeJob } from "../src/store.ts";

const [issueArg, worktree, ...rest] = process.argv.slice(2);
const pi = rest.indexOf("--phase");
const phase = pi >= 0 ? rest[pi + 1] : "pre-review";

if (!/^[0-9]+$/.test(issueArg ?? "") || !worktree || (phase !== "pre-review" && phase !== "pre-merge")) {
  console.error("usage: gate <issue> <worktree> [--phase pre-review|pre-merge]");
  process.exitCode = 2;
} else {
  try {
    const root = mainRoot();
    const id = jobId(Number(issueArg));
    const dir = jobDir(root, id);
    readJob(root, id); // no job, no folder to lock
    const result = withGateLock(dir, () => {
      const job = readJob(root, id);
      const { base } = loadWorktreeConfig(root);
      const { spec, from } = jobSandbox(root, job.issue, "gate", { path: worktree, branch: gitWithoutHooks(worktree, ["symbolic-ref", "--short", "HEAD"]).trim(), base });
      const r = runGate({
        checks: loadChecks(root),
        worktree,
        open: () => openCheckBox(realSbx(), spec, from),
        protectedPaths: loadConfig(root).protectedPaths,
        base,
        round: job.round,
        phase,
      });
      writeJob(root, recordGate(job, r, new Date()));
      // job.gate is cleared when the job goes back to build, so the next round reads the failure from here.
      writeGateReport(dir, r);
      return r;
    });
    for (const r of result.results) console.log(`${r.exitCode === 0 ? "pass" : "FAIL"}  ${r.name}${r.timedOut ? " (timed out)" : ""}`);
    for (const v of result.protectedViolations) console.log(`FAIL  protected path touched: ${v}`);
    console.log(result.passed ? "gate: passed" : "gate: failed");
    process.exitCode = result.passed ? 0 : 1;
  } catch (e) {
    console.error(`gate: the checks did not run, nothing recorded: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 3;
  }
}
