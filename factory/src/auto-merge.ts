// autoMerge needs a check marked as the tests (#208): without one, only agents' judgement stands between a job and the
// base branch. The mark, `"runsTests": true` in factory/checks.json, is a person's statement that the check runs real
// tests. Nothing can prove that the tests are good.
import type { Checks, JobConfig } from "./schemas.ts";
import { loadChecks, loadConfig } from "./store.ts";

/** Why these checks do not let `autoMerge` merge, or null when they do. `null` checks: the file is missing or cannot be read. */
export function autoMergeProblem(checks: Checks | null): string | null {
  if (checks === null) return "factory/checks.json is missing or not a valid list of checks, so none is marked as the tests";
  return checks.checks.some((c) => c.runsTests === true) ? null : 'no check in factory/checks.json is marked as the tests ("runsTests": true)';
}

/** The repo's checks, or null when the file is missing or cannot be read. */
export function readChecks(root: string): Checks | null {
  try {
    return loadChecks(root);
  } catch {
    return null;
  }
}

/**
 * The config a job is run with: `autoMerge` is off, with the reason, when no check is marked as the tests. The approver,
 * the queue, the stage rules and `job merge` all read that one setting, so all of them leave the merge to a person.
 * The doctor reads `loadConfig`: it judges what the file says.
 * @param checks the checks to judge; `job merge` passes the very ones its gate then runs
 */
export function loadJobConfig(root: string, checks: Checks | null = readChecks(root)): JobConfig {
  const config = loadConfig(root);
  const problem = config.autoMerge ? autoMergeProblem(checks) : null;
  return { ...config, autoMerge: config.autoMerge && problem === null, autoMergeProblem: problem };
}
