// The one-run-at-a-time lock beside a job (intake.lock, build.lock): exclusive create, holding the
// owner's pid. A session killed mid-run leaves its lock behind; a lock whose owner is no longer alive is
// taken over, so resuming after a kill needs no hand-deleting. An alive owner (or a lock that cannot be
// read) always refuses: that is the safe side, and costs at most a manual delete.
import fs from "node:fs";

import { isAlive } from "../../scripts/worktree/proc.mjs";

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

/** Lets go of a lock this process holds. One that someone else has taken since (ours was deleted) is left alone. */
export function releaseLock(file: string): void {
  if (ownerOf(file) === process.pid) fs.rmSync(file, { force: true });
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
  // The owner looks gone. Takeovers are serialised by an exclusive claim file, and the owner is read again
  // under it: while the stale file exists nobody else can create the lock, so only a takeover removes it,
  // and only one takeover at a time. A claim left by a crash refuses (safe side) until it is deleted.
  const claim = `${file}.takeover`;
  try {
    fs.writeFileSync(claim, `${process.pid}\n`, { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return `another run is taking over ${file}; if it crashed, delete ${claim}`;
    throw e;
  }
  try {
    if (fs.existsSync(file)) {
      const now2 = ownerOf(file);
      if (now2 === null || alive(now2)) return `another run holds ${file}${now2 === null ? " (unreadable)" : ` (pid ${now2} is alive)`}; if it crashed, delete that file`;
      fs.rmSync(file, { force: true });
    }
    write(file, now);
    return null;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return `another run took ${file} just now`;
    throw e;
  } finally {
    fs.rmSync(claim, { force: true });
  }
}
