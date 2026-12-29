// The gate's place to run the checks: a sandbox with the branch in it and no login of any kind.
import type { WorktreeInfo } from "./build-launch.ts";
import { openWithBranch, runCommand, type BranchIn, type CommandResult } from "./code-box.ts";
import { jobSandbox } from "./job-sandbox.ts";
import { realSbx, type SandboxSpec, type SbxHost } from "./sandbox.ts";

export interface CheckBox {
  /** Why the repo's own setup failed, or null. */
  setupProblem: string | null;
  run: (command: string, seconds: number) => CommandResult;
  close: () => void;
}

/** Throws when there is no safe sandbox to be had. */
export function openCheckBox(sbx: SbxHost, spec: SandboxSpec, from: BranchIn): CheckBox {
  const { box, setupProblem, close } = openWithBranch(sbx, spec, from);
  return { setupProblem, run: (command, seconds) => runCommand(box, command, seconds), close };
}

/** The place the gate of this job runs its checks in, made when it is called. */
export const gateBox = (root: string, issue: number, wt: WorktreeInfo) => (): CheckBox => {
  const { spec, from } = jobSandbox(root, issue, "gate", wt);
  return openCheckBox(realSbx(), spec, from);
};
