// The types of what the factory (factory/src, TypeScript) uses of git.mjs; not the whole module.
/** git's stdout as printed, with no hook and no fsmonitor set off. Throws on a non-zero exit. */
export function gitWithoutHooks(cwd: string, args: string[], opts?: { input?: string; timeout?: number; hooksOf?: string }): string;
