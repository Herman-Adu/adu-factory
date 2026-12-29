// git on this machine in a job's worktree. The branch there is unreviewed code, and git can be made to run it: a repo may keep its hooks
// in the tree (`core.hooksPath`), and even `git status` sets one off when it writes the index. So every git command the factory runs in a
// worktree goes through here, and the agents that start in one get the same settings.
import { gitWithoutHooks } from "../../scripts/worktree/git.mjs";

const LIMIT_MS = 10 * 60_000;

/** git's stdout as printed, with no hook set off. Throws on a non-zero exit. */
export const rawWorktreeGit = (worktree: string, ...args: string[]): string => gitWithoutHooks(worktree, args, { timeout: LIMIT_MS });

/** The same, trimmed. */
export const worktreeGit = (worktree: string, ...args: string[]): string => rawWorktreeGit(worktree, ...args).trim();

/** The environment of an agent that starts in a worktree: Claude Code looks at the repo with git by itself. */
export function agentEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const at = Number(env["GIT_CONFIG_COUNT"] ?? 0);
  return {
    ...env, GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_COUNT: String(at + 2),
    [`GIT_CONFIG_KEY_${at}`]: "core.hooksPath", [`GIT_CONFIG_VALUE_${at}`]: "/dev/null",
    [`GIT_CONFIG_KEY_${at + 1}`]: "core.fsmonitor", [`GIT_CONFIG_VALUE_${at + 1}`]: "false",
  };
}
