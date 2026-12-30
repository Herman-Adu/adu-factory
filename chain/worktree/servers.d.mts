// The types of what the factory (factory/src, TypeScript) uses of servers.mjs; not the whole module.
import type { ChainConfig, DevServers } from "./config.mjs";
/** What the servers of a worktree print, a file in it. */
export const LOG_FILE: string;
/** The record of what was started, a file in the worktree. */
export const RECORD_FILE: string;
/** The servers in the text of a record; `name` is null for the one of a `devServer`. Throws when it is not one. */
export function serversIn(text: string): Array<{ name: string | null; port: number }>;
/** The repo's servers in one shape; null when it has none. */
export function serversOf(config: Pick<ChainConfig, "devServer" | "devServers">): DevServers | null;
/** What was started for the worktree, or [] when nothing is on record. */
export function readServers(dir: string): Array<{ name: string | null; port: number; pid: number }>;
