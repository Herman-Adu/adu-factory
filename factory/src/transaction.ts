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
  const backup = fs.mkdtempSync(path.join(target, ".install-backup-"));
  const unique = [...new Set(paths)];
  const existed = new Set<string>();
  let keepBackup = false;
  try {
    unique.forEach((rel, i) => {
      const from = path.join(target, rel);
      if (fs.lstatSync(from, { throwIfNoEntry: false }) === undefined) return;
      fs.cpSync(from, path.join(backup, String(i)), { recursive: true, verbatimSymlinks: true });
      existed.add(rel);
    });
    return work();
  } catch (e) {
    const failed: string[] = [];
    unique.forEach((rel, i) => {
      const at = path.join(target, rel);
      try {
        fs.rmSync(at, { recursive: true, force: true });
        if (existed.has(rel)) {
          fs.mkdirSync(path.dirname(at), { recursive: true });
          fs.cpSync(path.join(backup, String(i)), at, { recursive: true, verbatimSymlinks: true });
        } else {
          // Directories the install created for it go too, once empty.
          for (let up = path.dirname(at); up !== target && fs.readdirSync(up).length === 0; up = path.dirname(up)) fs.rmdirSync(up);
        }
      } catch {
        failed.push(rel);
      }
    });
    if (failed.length > 0) {
      // Keep the backup: it is the only copy of what the project had.
      keepBackup = true;
      throw new Error(`${(e as Error).message}; rolling back also failed for ${failed.join(", ")}, the originals are in ${backup}`, { cause: e });
    }
    throw e;
  } finally {
    if (!keepBackup) fs.rmSync(backup, { recursive: true, force: true });
  }
}
