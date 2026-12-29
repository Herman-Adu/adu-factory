// The gate's place to run the checks: a sandbox with the branch in it and no login of any kind.
import { bringIn, runCommand, type BranchIn, type CommandResult } from "./code-box.ts";
import { openSandbox, type SandboxSpec, type SbxHost } from "./sandbox.ts";

export interface CheckBox {
  /** Why the repo's own setup failed, or null. */
  setupProblem: string | null;
  run: (command: string, seconds: number) => CommandResult;
  close: () => void;
}

/** Throws when there is no safe sandbox to be had. */
export function openCheckBox(sbx: SbxHost, spec: SandboxSpec, from: BranchIn): CheckBox {
  const box = openSandbox(sbx, spec);
  try {
    const { setupProblem } = bringIn(box, from);
    return { setupProblem, run: (command, seconds) => runCommand(box, command, seconds), close: box.close };
  } catch (e) {
    box.close();
    throw e;
  }
}
