// git on this machine in a job's worktree. The branch there is unreviewed code, and git can be made to run it: a repo may keep its hooks
// in the tree (`core.hooksPath`), and even `git status` sets one off when it writes the index; and the filter, diff and merge programs its
// config names are picked per file by the branch's `.gitattributes`. So every git command the factory itself runs in a worktree goes through
// here, and an agent that starts in one gets the same config.
import { gitWithoutPrograms, programsOff, withGitConfig } from "../../scripts/worktree/git.mjs";

// Windows looks for a program in the current folder before the PATH, and `gh` and `claude` start in the worktree, where the branch can
// have put one. This ends that for this process, whose environment is what counts, and for all it starts.
process.env["NoDefaultCurrentDirectoryInExePath"] = "1";

const LIMIT_MS = 10 * 60_000;

/** git's stdout as printed, with no program of the branch run. Throws on a non-zero exit. */
export const rawWorktreeGit = (worktree: string, ...args: string[]): string => gitWithoutPrograms(worktree, args, { timeout: LIMIT_MS });

/** The same, trimmed. */
export const worktreeGit = (worktree: string, ...args: string[]): string => rawWorktreeGit(worktree, ...args).trim();

/** `git diff` as git itself makes it: the diff programs of the config have a flag, not a setting. */
export const worktreeDiff = (worktree: string, ...args: string[]): string => rawWorktreeGit(worktree, "diff", "--no-ext-diff", "--no-textconv", ...args);

/** The environment of an agent that starts in a worktree: Claude Code looks at the repo with git by itself. */
export const agentEnv = (worktree: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv =>
  ({ ...withGitConfig(programsOff(worktree), env), GIT_OPTIONAL_LOCKS: "0" });
