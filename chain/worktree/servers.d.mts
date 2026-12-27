// The types of what the factory (factory/src, TypeScript) uses of servers.mjs; not the whole module.
/** What the servers of a worktree print, a file in it. */
export const LOG_FILE: string;
/** What was started for the worktree; `name` is null for the one of a `devServer`. */
export function readServers(dir: string): Array<{ name: string | null; port: number }>;
export const STILL_HELD: string;
