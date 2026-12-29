// Project addenda: what a project adds to a pinned agent's prompt without editing the agent. One file per
// agent, `factory/addenda/<agent>.addendum.md`, plain Markdown, appended after the pinned prompt. The files
// are the project's own: install never writes them, only pins their hashes in `addenda.lock.json` beside them, so the
// doctor sees one that changed without being pinned again. That record is the project's too, and apart from
// factory.lock.json: in a repo made from a template the template owns the lock, and cannot know its clients' addenda.
//
// The directory is apart from factory/agents because install replaces that one whole. A file here that
// would add nothing (a misspelt name, an agent that does not exist, no text) is an error, never skipped:
// a project that wrote a rule must not run without it.
import fs from "node:fs";
import path from "node:path";

import { INSTALL_AGAIN, hashDrift, hashText, lf, loadAgents, lstatOrNull, type Agent } from "./agents.ts";
import { linkProblem, symlinkIn } from "./chain.ts";
import { AddendaRecordSchema, FactoryLockSchema } from "./schemas.ts";

export const ADDENDA_DIR = "factory/addenda";
const RECORD = "addenda.lock.json";
/** Which addenda were pinned, and their hashes. */
export const ADDENDA_RECORD = `${ADDENDA_DIR}/${RECORD}`;
const LOCK = "factory.lock.json";
const FILE = /^([a-z][a-z0-9-]*)\.addendum\.md$/;

/** Addendum text by file name; null for a file that is there but cannot be read. */
export type AddendumFiles = ReadonlyMap<string, string | null>;

/** The files of the directory listing that must each be an addendum: all but its README and the record. */
export const addendumFiles = (listing: string[], read: (file: string) => string | null): AddendumFiles =>
  new Map(listing.filter((f) => f !== "README.md" && f !== RECORD).sort().map((f) => [f, read(f)]));

/** Why each file that cannot be used cannot be, for a project with these agents. */
export function addendaProblems(files: AddendumFiles, agents: readonly string[]): string[] {
  return [...files].flatMap(([file, text]) => {
    const name = FILE.exec(file)?.[1];
    if (name === undefined) return [`${file}: file name must be <agent>.addendum.md`];
    if (!agents.includes(name)) return [`${file}: no agent named "${name}" (have: ${agents.join(", ") || "none"})`];
    if (text === null) return [`${file}: cannot be read`];
    if (text.trim() === "") return [`${file}: is empty; write the rules or delete the file`];
    return [];
  });
}

/** The hashes in a record's text; null when they cannot be read, such as after a merge conflict. */
function parseRecord(text: string): Record<string, string> | null {
  try {
    return AddendaRecordSchema.parse(JSON.parse(text)).addenda;
  } catch {
    return null;
  }
}

/** What differs between the addenda and the record. `record` is its text, null when there is none: nothing was pinned. */
export function addendaDrift(files: AddendumFiles, record: string | null): string[] {
  const pinned = record === null ? {} : parseRecord(record);
  return pinned === null ? [`${ADDENDA_RECORD}: cannot be read`] : driftFrom(files, pinned);
}

const driftFrom = (files: AddendumFiles, pinned: Record<string, string>, where = ADDENDA_RECORD): string[] =>
  hashDrift(hashes(files), pinned, "changed since it was pinned", where);

const hashes = (files: AddendumFiles): Record<string, string> => Object.fromEntries([...files].map(([f, text]) => [f, hashText(text ?? "")]));

/** The addenda of the project at `root`. A missing directory is none; a file that cannot be read throws. */
export function readAddenda(root: string): AddendumFiles {
  const dir = path.join(root, ADDENDA_DIR);
  if (lstatOrNull(dir) === null) return new Map();
  return addendumFiles(fs.readdirSync(dir), (f) => fs.readFileSync(path.join(dir, f), "utf8"));
}

const readRecord = (root: string): string | null =>
  lstatOrNull(path.join(root, ADDENDA_RECORD)) === null ? null : fs.readFileSync(path.join(root, ADDENDA_RECORD), "utf8");

/** The same for the project at `root`. */
export const recordedDrift = (root: string): string[] => addendaDrift(readAddenda(root), readRecord(root));

/** sha256 per addendum. */
export const hashAddenda = (root: string): Record<string, string> => hashes(readAddenda(root));

/** Throws unless every addendum in the project can be used with these agents. */
export function assertAddenda(root: string, agents: readonly string[]): void {
  const problems = addendaProblems(readAddenda(root), agents);
  if (problems.length > 0) throw new Error(`${ADDENDA_DIR}: ${problems.join("; ")}`);
}

const withAddendum = (prompt: string, text: string): string =>
  `${prompt}\n\n## Project addendum\n\nThis project's owner wrote this section. It adds to the rules above and never relaxes them.\n\n${lf(text).trim()}`;

/** The agents as this project launches them: each pinned prompt, then the project's addendum to it, if any. */
export function loadProjectAgents(root: string): Agent[] {
  const agents = loadAgents(path.join(root, "factory/agents"));
  assertAddenda(root, agents.map((a) => a.name));
  const files = readAddenda(root);
  return agents.map((a) => {
    const text = files.get(`${a.name}.addendum.md`);
    return typeof text === "string" ? { ...a, prompt: withAddendum(a.prompt, text) } : a;
  });
}

export interface Pin {
  /** The addenda that are pinned now. */
  files: string[];
  /** What differed from what was pinned before. */
  drift: string[];
  /** Whether the record on disk is out of date, so that a pin writes it. */
  changed: boolean;
}

/**
 * What a pin would do; writes nothing.
 * @param legacy the hashes from factory.lock.json, where installs kept them before the record existed. Read only while there is no record
 */
export function planPin(root: string, legacy?: Record<string, string>): Pin {
  const addenda = readAddenda(root);
  const record = readRecord(root);
  const files = [...addenda.keys()];
  if (record === null) return { files, drift: legacy === undefined ? driftFrom(addenda, {}) : driftFrom(addenda, legacy, LOCK), changed: files.length > 0 };
  const drift = addendaDrift(addenda, record);
  return { files, drift, changed: drift.length > 0 };
}

/** Records the project's addenda, and writes nothing else: factory.lock.json is not the project's to change. Safe to repeat. */
export function pinAddenda(root: string, legacy?: Record<string, string>): Pin {
  const link = symlinkIn(root, ADDENDA_RECORD);
  if (link !== null) throw new Error(linkProblem(link));
  loadProjectAgents(root); // an addendum no run could use must not be pinned
  const lock = path.join(root, LOCK);
  if (!fs.existsSync(lock)) throw new Error(`${lock} is missing: ${INSTALL_AGAIN}`);
  // The doctor knows the agents from the lock, so it would refuse what is pinned here for ever.
  if (FactoryLockSchema.parse(JSON.parse(fs.readFileSync(lock, "utf8"))).agents === undefined) throw new Error(`${lock} records no agents: ${INSTALL_AGAIN}`);
  const pin = planPin(root, legacy);
  if (pin.changed) fs.writeFileSync(path.join(root, ADDENDA_RECORD), `${JSON.stringify({ schemaVersion: 1, addenda: hashAddenda(root) }, null, 2)}\n`);
  return pin;
}
