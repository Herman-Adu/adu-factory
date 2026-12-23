// Project addenda: what a project adds to a pinned agent's prompt without editing the agent. One file per
// agent, `factory/addenda/<agent>.addendum.md`, plain Markdown, appended after the pinned prompt. The files
// are the project's own: install never writes them, only hashes them into factory.lock.json (`addenda`,
// apart from `agents`), so the doctor sees one that changed without being pinned again.
//
// The directory is apart from factory/agents because install replaces that one whole. A file here that
// would add nothing (a misspelt name, an agent that does not exist, no text) is an error, never skipped:
// a project that wrote a rule must not run without it.
import fs from "node:fs";
import path from "node:path";

import { hashDrift, hashText, lf, loadAgents, lstatOrNull, type Agent } from "./agents.ts";
import { FactoryLockSchema } from "./schemas.ts";

export const ADDENDA_DIR = "factory/addenda";
const LOCK = "factory.lock.json";
const FILE = /^([a-z][a-z0-9-]*)\.addendum\.md$/;

/** Addendum text by file name; null for a file that is there but cannot be read. */
export type AddendumFiles = ReadonlyMap<string, string | null>;

/** The files of the directory listing that must each be an addendum: all but its README. */
export const addendumFiles = (listing: string[], read: (file: string) => string | null): AddendumFiles =>
  new Map(listing.filter((f) => f !== "README.md").sort().map((f) => [f, read(f)]));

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

/** What differs between the addenda and the hashes the lock recorded. A lock from before addenda existed recorded none. */
export const addendaDrift = (files: AddendumFiles, locked: Record<string, string> = {}): string[] =>
  hashDrift(hashes(files), locked, "changed since it was pinned");

const hashes = (files: AddendumFiles): Record<string, string> => Object.fromEntries([...files].map(([f, text]) => [f, hashText(text ?? "")]));

/** The addenda of the project at `root`. A missing directory is none; a file that cannot be read throws. */
export function readAddenda(root: string): AddendumFiles {
  const dir = path.join(root, ADDENDA_DIR);
  if (lstatOrNull(dir) === null) return new Map();
  return addendumFiles(fs.readdirSync(dir), (f) => fs.readFileSync(path.join(dir, f), "utf8"));
}

/** sha256 per addendum, for the lock. */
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

/** Records the project's addenda in its lock, changing nothing else there. Returns the hashes. */
export function pinAddenda(root: string): Record<string, string> {
  loadProjectAgents(root); // an addendum no run could use must not be pinned
  const file = path.join(root, LOCK);
  if (!fs.existsSync(file)) throw new Error(`${file} is missing: install the factory first`);
  const lock = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  // The doctor knows the agents from the lock, so it would refuse what is pinned here for ever.
  if (FactoryLockSchema.parse(lock).agents === undefined) throw new Error(`${file} records no agents: re-run the template's install`);
  const addenda = hashAddenda(root);
  fs.writeFileSync(file, `${JSON.stringify({ ...lock, addenda }, null, 2)}\n`);
  return addenda;
}
