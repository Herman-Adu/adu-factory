// The agent launcher's gate. The launch flags are version-gated, so a launch on a missing or
// too-old `claude` fails closed: nothing is spawned and no verdict is recorded.
import { MIN_CLAUDE_VERSION, checkClaudeVersion } from "./claude-version.ts";

export interface LaunchDeps {
  /** `claude --version` stdout, or null when `claude` is missing or cannot run. */
  readVersion: () => string | null;
  /** Starts the agent. Called only after the version check passes. */
  spawn: () => { exitCode: number };
}

export type LaunchResult = { launched: true; exitCode: number } | { launched: false; message: string };

export function launchAgent(deps: LaunchDeps): LaunchResult {
  const output = deps.readVersion();
  if (output === null) {
    return { launched: false, message: `claude was not found on PATH; ${MIN_CLAUDE_VERSION} or newer is required` };
  }
  const check = checkClaudeVersion(output);
  if (!check.ok) return { launched: false, message: check.message };
  return { launched: true, ...deps.spawn() };
}
