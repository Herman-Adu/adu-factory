// A side effect that may fail without undoing what is already recorded.

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Runs one side effect. A throw becomes a problem for a person to finish; returns whether it succeeded. */
export function attempt(problems: string[], what: string, f: () => void): boolean {
  try { f(); return true; } catch (e) { problems.push(`${what}: ${messageOf(e)}`); return false; }
}
