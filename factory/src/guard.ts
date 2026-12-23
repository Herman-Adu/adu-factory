// Keeps the job folder's records out of the builder's hands. The builder can write to the folder (its report and
// the PR body go there), but later agents trust what the spine wrote in it. `job.json` is not covered: it may
// change legitimately while a builder runs, and build-run.ts re-reads it.
import fs from "node:fs";
import path from "node:path";

/** The ticket, what a person said, every raw agent result, each gate report, and everything in a round's folder. */
const RECORD = /^(intake-input\.json|feedback-\d+\.md|.+-raw(-\d+)?\.json|round-\d+-.+\.md|round-\d+\/[^/]+)$/;

/** Each record's text, or null for something that is not a file, which is never the spine's. */
function read(dir: string): Map<string, string | null> {
  const found = new Map<string, string | null>();
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const name = path.relative(dir, path.join(e.parentPath, e.name)).replaceAll("\\", "/");
    if (RECORD.test(name)) found.set(name, e.isFile() ? fs.readFileSync(path.join(dir, name), "utf8") : null);
  }
  return new Map([...found].sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Remembers the records as they are now. The returned check, called once the builder has ended, puts back every one
 * it changed, added or deleted, keeps what it wrote as `tampered-<n>-<name>`, and returns the names.
 */
export function guardRecords(dir: string): () => string[] {
  const before = read(dir);
  return () => {
    const after = read(dir);
    const touched = [...new Set([...before.keys(), ...after.keys()])].filter((f) => before.get(f) !== after.get(f));
    for (const f of touched) {
      if (after.has(f)) fs.renameSync(path.join(dir, f), unused(dir, f));
      const original = before.get(f);
      if (typeof original !== "string") continue;
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), original);
    }
    return touched;
  };
}

/** The first free name, so an earlier attempt's evidence is kept too. */
function unused(dir: string, f: string): string {
  for (let n = 1; ; n++) {
    const file = path.join(dir, `tampered-${n}-${f.replaceAll("/", "-")}`);
    if (!fs.existsSync(file)) return file;
  }
}
