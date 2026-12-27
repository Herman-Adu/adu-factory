// Keeps the job folder's records out of the builder's hands, while it runs and while the gate runs the code it wrote.
// The builder can write to the folder (its report and the PR body go there), but later agents trust what the spine wrote in it. `job.json` is not covered: it may
// change legitimately while a builder runs, and build-run.ts re-reads it.
import fs from "node:fs";
import path from "node:path";

/** Both phases of `gateFile` (src/gate.ts). */
const GATE_REPORT = "round-\\d+-gate(-pre-merge)?\\.md";

/**
 * What the spine writes in a job folder for a later agent to go by, or for the audit. Not `build.md` and its
 * `build.prev-<k>.md` copies: they are the builder's own report. Case is ignored because Windows paths ignore it.
 */
const RECORD = new RegExp(`^(${[
  "intake-input\\.json",
  "feedback-\\d+\\.md",
  "(intake|build|approve|review-[^/]+)-raw(-\\d+)?\\.json",
  GATE_REPORT,
  "round-\\d+/((review|earlier)-[^/]*\\.md|gate\\.md|decision\\.md|diff\\.patch|app\\.log|page-[^/]*/[^/]*)",
].join("|")})$`, "i");

/** Records an agent is pointed at because they are there: a new one is a forgery. The rest are named in `job.json` or
 * overwritten, so a new one matters only when it is not a file: the spine could not write over it. */
const FOUND_BY_NAME = new RegExp(`^(feedback-\\d+\\.md|${GATE_REPORT}|round-\\d+/review-[^/]*\\.md)$`, "i");

/** Each record's bytes (a screenshot is not text), or null for something that is not a file, which is never the spine's. */
function read(dir: string): Map<string, Buffer | null> {
  const found = new Map<string, Buffer | null>();
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const name = path.relative(dir, path.join(e.parentPath, e.name)).replaceAll("\\", "/");
    if (RECORD.test(name)) found.set(name, e.isFile() ? fs.readFileSync(path.join(dir, name)) : null);
  }
  return new Map([...found].sort(([a], [b]) => a.localeCompare(b)));
}

const same = (a: Buffer | null | undefined, b: Buffer | null | undefined): boolean => (a && b ? a.equals(b) : a === b);

/**
 * Remembers the records as they are now. The returned check, called once the builder, or the gate's checks, have ended, puts back every one
 * it changed or deleted, takes away a forged one, keeps what it wrote as `tampered-<n>-<name>`, and returns the names.
 */
export function guardRecords(dir: string): () => string[] {
  const before = read(dir);
  return () => {
    fs.mkdirSync(dir, { recursive: true }); // the whole folder may be gone: its records are put back all the same
    // A file or a link in a round folder's place goes first: through a link, the records below would be another folder's.
    const posing: string[] = [];
    const clear = (parent: string, folder: RegExp): string[] => {
      const found = fs.readdirSync(path.join(dir, parent), { withFileTypes: true }).filter((e) => folder.test(e.name)).map((e) => ({ name: path.posix.join(parent, e.name), real: e.isDirectory() }));
      for (const { name } of found.filter((f) => !f.real)) { setAside(dir, name); posing.push(name); }
      return found.filter((f) => f.real).map((f) => f.name);
    };
    for (const round of clear("", /^round-\d+$/i)) clear(round, /^page-/i);
    const after = read(dir);
    const touched = [
      ...posing,
      ...[...before.keys()].filter((f) => !same(before.get(f), after.get(f))),
      ...[...after.keys()].filter((f) => !before.has(f) && (FOUND_BY_NAME.test(f) || after.get(f) === null)),
    ];
    // All aside first: on Windows two spellings can be one file, and a restored record must not be moved again.
    for (const f of touched) setAside(dir, f);
    for (const f of touched) {
      const original = before.get(f);
      if (!original) continue;
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), original);
    }
    return touched;
  };
}

/** Moves the builder's version, if there is one, to the first free name, so an earlier attempt's evidence is kept too. */
function setAside(dir: string, f: string): void {
  const from = path.join(dir, f);
  // lstat, not existsSync: a dead link is there, and is not a free name.
  const isThere = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
  if (!isThere(from)) return;
  for (let n = 1; ; n++) {
    const to = path.join(dir, `tampered-${n}-${f.replaceAll("/", "-")}`);
    if (!isThere(to)) return fs.renameSync(from, to);
  }
}
