// The types of what the factory (factory/src, TypeScript) uses of git.mjs; not the whole module.
/** git's stdout as printed, with no hook, filter or merge program set off. Throws on a non-zero exit. */
export function gitWithoutPrograms(cwd: string, args: string[], opts?: { input?: string; timeout?: number; of?: string }): string;
/** The config that sees to that, for the repo at `dir`. */
export function programsOff(dir: string): [key: string, value: string][];
/** `env` with that config on top of what it already sets. */
export function withGitConfig(config: [key: string, value: string][], env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
