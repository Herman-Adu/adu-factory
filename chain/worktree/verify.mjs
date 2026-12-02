// The generic verify runner: the steps come from worktree.config.json, not from this file.
import fs from "node:fs";

/**
 * Run `steps` in order. `runStep(name, env)` returns an exit status; 0 passes.
 * The marker is the pass record the rung block reads.
 */
export function runVerify({ steps, env, runStep, marker, head, log, logError = log }) {
  // A rerun starts with no pass on record: a failed rerun at the same HEAD must not leave
  // an earlier success standing.
  fs.rmSync(marker, { force: true });
  for (const name of steps) {
    log(`\n== verify: ${name} ==`);
    const status = runStep(name, env);
    if (status !== 0) {
      logError(`\nverify FAILED at step: ${name}`);
      // A null status is a signal kill: still a failure, never an exit 0.
      return { ok: false, status: status ?? 1, failed: name };
    }
  }
  fs.writeFileSync(marker, JSON.stringify({ sha: head }));
  log("\nverify: all steps passed");
  return { ok: true, status: 0 };
}
