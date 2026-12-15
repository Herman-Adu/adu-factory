// The one-run-at-a-time lock beside a job (intake.lock, build.lock): exclusive create, holding the
// owner's pid. A session killed mid-run leaves its lock behind; a lock whose owner is no longer alive is
// taken over, so resuming after a kill needs no hand-deleting. An alive owner (or a lock that cannot be
// read) always refuses: that is the safe side, and costs at most a manual delete.
import fs from "node:fs";

import { isAlive } from "./worktree.ts";

const write = (file: string, now: Date) =>
  fs.writeFileSync(file, `${JSON.stringify({ startedAt: now.toISOString(), pid: process.pid })}\n`, { flag: "wx" });

/** The pid in a lock file, or null when it cannot be read. */
function ownerOf(file: string): number | null {
  try {
    const pid = (JSON.parse(fs.readFileSync(file, "utf8")) as { pid?: unknown }).pid;
    return Number.isInteger(pid) && (pid as number) > 0 ? (pid as number) : null;
  } catch {
    return null;
  }
}

/** Takes the lock. Null on success, or why not. `alive` is injectable for tests. */
export function acquireLock(file: string, now: Date, alive: (pid: number) => boolean = isAlive): string | null {
  try {
    write(file, now);
    return null;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const owner = ownerOf(file);
  if (owner === null || alive(owner)) {
    return `another run holds ${file}${owner === null ? " (unreadable)" : ` (pid ${owner} is alive)`}; if it crashed, delete that file`;
  }
  // The owner is gone. Removing then creating exclusively: of two processes doing this at once, one create fails and refuses.
  fs.rmSync(file, { force: true });
  try {
    write(file, now);
    return null;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return `another run took ${file} just now`;
    throw e;
  }
}
