// The types of what the factory (factory/src, TypeScript) uses of proc.mjs; not the whole module.
export function isAlive(pid: number): boolean;
/** Whether nothing on this machine listens on the port, on any of its local addresses. */
export function isPortFree(port: number): Promise<boolean>;
/** Ends a process and what it started. */
export function killTree(pid: number): void;
