// The types the factory (factory/src, TypeScript) reads package-manager.mjs through.
export interface PackageManager {
  name: "npm" | "pnpm" | "yarn";
  /** Installs from the lockfile and fails rather than change it. */
  install: string[];
  /** The same for a new worktree: prefers what is already on the machine. */
  setup: string[];
  /** The same for a checkout that has a node_modules, with no terminal to ask in. */
  refresh: string[];
  /** `refresh` deletes every node_modules itself. */
  refreshDeletes: boolean;
  /** Adds the dependency named after it. */
  add: string[];
  /** The commands that belong to it. */
  tools: string[];
  /** A plain `install` in CI does not change the lockfile. */
  ciFreezes: boolean;
}
/** Reads files through `read`, null when absent. Throws an Error that says what to set when the repo does not tell. */
export function packageManagerOf(read: (rel: string) => string | null): PackageManager;
/** The lockfiles of other managers in a repo that was taken for npm by its lockfile alone. */
export function strayLockfiles(read: (rel: string) => string | null): string[];
/** The names a lockfile can have: of one manager, or of all. */
export function lockfilesOf(name?: PackageManager["name"]): string[];
/** The folders of a workspace's packages, `.` for the root, as a pnpm lockfile lists them; null when it does not. */
export function pnpmPackages(lockfile: string): string[] | null;
/** Every command that belongs to one of them. */
export const MANAGER_TOOLS: string[];
/** A command's words from its tool on: no variables before it, no Corepack, and the tool's bare name. */
export function ownWords(words: string[]): string[];
/** The same for a directory. */
export function readPackageManager(dir: string): PackageManager;
/** The command that runs a package.json script, `args` reaching the script as they are. */
export function runScript(pm: PackageManager, script: string, args?: string[]): string[];
export function withArgs(command: string[], args: string[]): string[];
