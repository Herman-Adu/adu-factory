// The types the factory (factory/src, TypeScript) reads package-manager.mjs through.
export interface PackageManager {
  name: "npm" | "pnpm" | "yarn";
  /** Installs from the lockfile and fails rather than change it. */
  install: string[];
  /** The same for a new worktree: prefers what is already on the machine. */
  setup: string[];
  /** Adds the dependency named after it. */
  add: string[];
  /** The commands that belong to it. */
  tools: string[];
  /** A plain `install` in CI does not change the lockfile. */
  ciFreezes: boolean;
}
/** Reads files through `read`, null when absent. Throws an Error that says what to set when the repo does not tell. */
export function packageManagerOf(read: (rel: string) => string | null): PackageManager;
/** The same for a directory. */
export function readPackageManager(dir: string): PackageManager;
/** The command that runs a package.json script, `args` reaching the script as they are. */
export function runScript(pm: PackageManager, script: string, args?: string[]): string[];
export function withArgs(command: string[], args: string[]): string[];
