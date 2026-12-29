// The builder's place to work: a sandbox signed in to Claude and to nothing else, with the branch and copies of the job's files.
import { BUILD_TIMEOUT_MS } from "./build-launch.ts";
import { WORKSPACE, isClean, openWithBranch, takeBranch, type BranchIn, type Taken } from "./code-box.ts";
import type { SandboxSpec, SbxHost } from "./sandbox.ts";
import { worktreeGit } from "./worktree-git.ts";

/** Copies of the job's files, in the sandbox. */
export const BOX_JOB_DIR = "/home/agent/job";
/** More than a report needs. */
const REPORT_LIMIT = 1024 * 1024;

export interface BuildBox {
  /** `claude --version` in there, or null when it does not run. */
  readVersion: () => string | null;
  /** What the repo's own setup printed when it failed, or null. */
  setupProblem: string | null;
  /** Puts a file in beside the copies of the job's files; returns its path in there. */
  give: (name: string, data: string | Buffer) => string;
  /** Runs `claude` on the branch with the prompt on stdin; its stdout, or null when it did not end well or in time. */
  runClaude: (args: string[], prompt: string) => string | null;
  /** The text of a file the builder wrote beside those copies, or null. Throws when it is too large to be one. */
  read: (name: string) => string | null;
  /** Nothing in the builder's checkout is uncommitted. */
  clean: () => boolean;
  /** Brings the builder's commits to the worktree. */
  take: () => Taken;
  close: () => void;
}

/** Throws when there is no safe sandbox to be had. */
export function openBuildBox(sbx: SbxHost, spec: SandboxSpec, from: BranchIn): BuildBox {
  // The builder cannot fetch: a conflict round merges what is brought in here.
  worktreeGit(from.worktree, "fetch", "-q", "origin", from.base);
  const { box, start, setupProblem, close } = openWithBranch(sbx, spec, from);
  return {
    setupProblem,
    readVersion: () => {
      const r = box.exec(["claude", "--version"]);
      return r.status === 0 ? r.stdout.toString("utf8") : null;
    },
    give: (name, data) => {
      const file = `${BOX_JOB_DIR}/${name}`;
      box.write(file, data);
      return file;
    },
    runClaude: (args, prompt) => {
      // The limit is in there as well: a command goes on in the sandbox when this process is killed.
      const r = box.exec(["timeout", "-k", "10", String(BUILD_TIMEOUT_MS / 1000), "claude", ...args], { cwd: WORKSPACE, input: prompt, timeoutMs: BUILD_TIMEOUT_MS + 60_000 });
      return r.status === 0 ? r.stdout.toString("utf8") : null; // fail closed on a non-zero exit
    },
    read: (name) => box.read(`${BOX_JOB_DIR}/${name}`, REPORT_LIMIT)?.toString("utf8") ?? null,
    clean: () => isClean(box),
    take: () => takeBranch(box, { worktree: from.worktree, branch: from.branch, start }),
    close,
  };
}
