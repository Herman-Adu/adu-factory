// Keeps the job folder's records out of the builder's hands. The builder can write to the folder (its report goes
// there), and the reviewers later trust two kinds of file in it: what a person said, and their own stored reviews.
import fs from "node:fs";
import path from "node:path";

/** `feedback-<k>.md` (src/human.ts) and `review-<lens>-raw[-<n>].json` (saveRawResult). */
const RECORD = /^(feedback-\d+\.md|review-.+-raw(-\d+)?\.json)$/;

const read = (dir: string): Map<string, string> =>
  new Map(fs.readdirSync(dir).filter((f) => RECORD.test(f)).sort().map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")]));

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
      if (original !== undefined) fs.writeFileSync(path.join(dir, f), original);
    }
    return touched;
  };
}

/** The first free name, so an earlier attempt's evidence is kept too. */
function unused(dir: string, f: string): string {
  for (let n = 1; ; n++) {
    const file = path.join(dir, `tampered-${n}-${f}`);
    if (!fs.existsSync(file)) return file;
  }
}
