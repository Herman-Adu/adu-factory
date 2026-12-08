// The generic verify runner: the steps come from worktree.config.json, not from this file.

/**
 * Run `steps` in order. `runStep(name, env)` returns an exit status; 0 passes.
 */
export function runVerify({ steps, env, runStep, log, logError = log }) {
  for (const name of steps) {
    log(`\n== verify: ${name} ==`);
    const status = runStep(name, env);
    if (status !== 0) {
      logError(`\nverify FAILED at step: ${name}`);
      // A null status is a signal kill: still a failure, never an exit 0.
      return { ok: false, status: status ?? 1, failed: name };
    }
  }
  log("\nverify: all steps passed");
  return { ok: true, status: 0 };
}
