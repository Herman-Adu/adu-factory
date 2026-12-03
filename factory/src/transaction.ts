// All-or-nothing for the installer. A failure partway through a copy (disk full, a file
// locked on Windows) must not leave a project half updated under its old lock.
//
// Before anything is written, every path the install may touch is backed up into a
// temporary directory inside the target (same volume, so it is cheap and never leaves the
// project). If the work throws, each touched path is removed and its backup put back, and
// a path that did not exist before is left absent. The backup is deleted either way.
import fs from "node:fs";
import path from "node:path";

/**
 * @param target the project root; every entry of `paths` is relative to it, with `/` separators
 * @param paths everything `work` may create, replace or delete (a directory covers what is under it)
 */
export function allOrNothing<T>(target: string, paths: string[], work: () => T): T {
  // A path that is, or sits behind, a symlink is never backed up or restored: rollback
  // would delete and recreate whatever the link points at, outside the target. The
  // install refuses or skips such paths itself, so it writes nothing there to undo.
  // Filtered before the backup directory exists: an lstat error here leaves nothing behind.
  const unique = [...new Set(paths)].filter((rel) => !behindSymlink(target, rel));
  const backup = fs.mkdtempSync(path.join(target, ".install-backup-"));
  const existed = new Set<string>();
  // Directories that are absent now, so only those are pruned on rollback.
  const absentDirs = new Set<string>();
  let keepBackup = false;
  try {
    // Snapshot first. A failure here has changed nothing in the target, so it must not
    // roll back: originals whose backup is incomplete would be deleted without a copy.
    try {
      unique.forEach((rel, i) => {
        const from = path.join(target, rel);
        if (fs.lstatSync(from, { throwIfNoEntry: false }) === undefined) {
          for (let up = path.dirname(from); up !== target && fs.lstatSync(up, { throwIfNoEntry: false }) === undefined; up = path.dirname(up)) absentDirs.add(up);
          return;
        }
        fs.cpSync(from, path.join(backup, String(i)), { recursive: true, verbatimSymlinks: true });
        existed.add(rel);
      });
      // Which numbered copy is which path, so a kept backup can be restored by hand.
      const manifest: Record<string, string> = {};
      unique.forEach((rel, i) => {
        if (existed.has(rel)) manifest[String(i)] = rel;
      });
      fs.writeFileSync(path.join(backup, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    } catch (e) {
      throw new SnapshotError(e);
    }
    return work();
  } catch (e) {
    if (e instanceof SnapshotError) throw e.cause;
    const failed: string[] = [];
    unique.forEach((rel, i) => {
      const at = path.join(target, rel);
      try {
        fs.rmSync(at, { recursive: true, force: true });
        if (existed.has(rel)) {
          fs.mkdirSync(path.dirname(at), { recursive: true });
          fs.cpSync(path.join(backup, String(i)), at, { recursive: true, verbatimSymlinks: true });
        }
      } catch {
        failed.push(rel);
      }
    });
    // Directories the install created go too, deepest first, once empty. Ones that
    // existed before, or are already gone, are not touched.
    for (const dir of [...absentDirs].sort((x, y) => y.length - x.length)) {
      try {
        if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") failed.push(path.relative(target, dir));
      }
    }
    if (failed.length > 0) {
      // Keep the backup: it is the only copy of what the project had.
      keepBackup = true;
      throw new RollbackFailed(`${(e as Error).message}; rolling back also failed for ${failed.join(", ")}, the originals are in ${backup}`, e);
    }
    throw e;
  } finally {
    // A cleanup failure must not replace the transaction's result (a successful install,
    // or the error that caused the rollback): report the leftover directory instead.
    if (!keepBackup) {
      try {
        fs.rmSync(backup, { recursive: true, force: true });
      } catch (err) {
        console.warn(`install: warning: could not remove the temporary backup ${backup} (${(err as Error).message}); delete it by hand`);
      }
    }
  }
}

function behindSymlink(root: string, rel: string): boolean {
  let cur = root;
  for (const part of rel.split("/")) {
    cur = path.join(cur, part);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st === undefined) return false;
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

/** The install failed and so did the undo: the project may be half updated, and the backup holds the originals. */
export class RollbackFailed extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
  }
}

class SnapshotError extends Error {
  override cause: unknown;
  constructor(cause: unknown) {
    super("snapshot failed");
    this.cause = cause;
  }
}
