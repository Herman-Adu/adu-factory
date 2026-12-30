// The types the factory (factory/src, TypeScript) reads config.mjs through.
export interface DevServer {
  command: string[];
  port: number;
  health: string;
  expect: number;
}
/** One command that starts several services. `{port}` or `{port:<name>}` in it is where a service's port goes. */
export interface DevServers {
  command: string[];
  services: Array<{ name: string; port: number; health: string; expect: number }>;
}
/** The repo's own commands, run in the worktree. */
export interface Environment {
  start: string[];
  stop: string[];
  status: string[];
  /** What the environment is built from or run by; none unless the repo says. */
  paths: string[];
}
export interface ChainConfig {
  schemaVersion: number;
  base: string;
  copy: string[];
  postSetup: string[][];
  /** At most one of `devServer` and `devServers` is set. */
  devServer: DevServer | null;
  devServers: DevServers | null;
  environment: Environment | null;
  /** What counts as the app; null when the repo does not say, and then every file does. */
  appPaths: string[] | null;
  review: "copilot" | "local";
  /** The checks that must end in `success` before a merge. */
  requiredChecks: string[];
  /** How long a merge waits for its checks; null leaves `finish` and `job merge` their own limits. */
  checksTimeoutMinutes: number | null;
  /** Prints `merge` or `squash` for a PR; null when the repo has no such command. */
  mergeMethodCommand: string[] | null;
  verify: { steps: string[]; env: Record<string, string> };
}
/** How long to wait for the checks, in ms: the config's limit, or the caller's own. */
export function checksLimitMs(config: Pick<ChainConfig, "checksTimeoutMinutes">, ownMs: number): number;
/** Throws an Error naming the field: an unknown version, an unknown key or a malformed value. */
export function parseConfig(raw: unknown): ChainConfig;
/** The same for a file, which is named also when it is missing or not JSON. */
export function readConfig(file: string): ChainConfig;
