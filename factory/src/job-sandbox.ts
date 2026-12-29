// What a job's sandbox is made of, read from the main checkout: a branch cannot choose its own hosts, files or setup.
import { readPackageManager } from "../../scripts/worktree/package-manager.mjs";
import type { WorktreeInfo } from "./build-launch.ts";
import type { BranchIn } from "./code-box.ts";
import type { SandboxAgent, SandboxRole, SandboxSpec } from "./sandbox.ts";
import { loadConfig, loadWorktreeConfig } from "./store.ts";

/** Throws when the main checkout's config or package manager cannot be read. */
export function jobSandbox(root: string, issue: number, role: SandboxRole, wt: WorktreeInfo): { spec: SandboxSpec; from: BranchIn } {
  const { sandbox } = loadConfig(root);
  const agent: SandboxAgent = role === "build" ? "claude" : "shell";
  return {
    spec: { root, issue, role, agent, packageManager: readPackageManager(root), config: sandbox },
    from: { root, worktree: wt.path, branch: wt.branch, base: wt.base, postSetup: loadWorktreeConfig(root).postSetup, envFiles: sandbox?.envFiles ?? [] },
  };
}
