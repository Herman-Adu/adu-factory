// Project addenda: what a project adds to a pinned agent's prompt without editing the agent. One file per
// agent, `factory/addenda/<agent>.addendum.md`, plain Markdown, appended after the pinned prompt. The files
// are the project's own: install never writes them, only hashes them into factory.lock.json (`addenda`,
// apart from `agents`), so the doctor sees one that changed without being pinned again.
//
// The directory is apart from factory/agents because install replaces that one whole. A file here that
// would add nothing (a misspelt name, an agent that does not exist, no text) is an error, never skipped:
// a project that wrote a rule must not run without it.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { loadAgents, lstatOrNull, type Agent } from "./agents.ts";
import { FactoryLockSchema } from "./schemas.ts";

export const ADDENDA_DIR = "factory/addenda";
const LOCK = "factory.lock.json";
const FILE = /^([a-z][a-z0-9-]*)\.addendum\.md$/;

/** The one file in the directory that is documentation, not an addendum. */
export const isAddendum = (file: string): boolean => file !== "README.md";

const lf = (text: string) => text.replace(/\r\n/g, "\n");

/** sha256 with line endings normalised, as the agents are hashed. */
export const hashAddendum = (text: string): string => crypto.createHash("sha256").update(lf(text)).digest("hex");

/** Why this file cannot be used, or null. */
export function addendumProblem(file: string, text: string, agents: readonly string[]): string | null {
  const name = FILE.exec(file)?.[1];
  if (name === undefined) return `${file}: file name must be <agent>.addendum.md`;
  if (!agents.includes(name)) return `${file}: no agent named "${name}" (have: ${agents.join(", ") || "none"})`;
  if (text.trim() === "") return `${file}: is empty; write the rules or delete the file`;
  return null;
}

/** Text of each addendum in a project, by file name. A missing directory is no addenda. */
function readAddenda(root: string): Map<string, string> {
  const dir = path.join(root, ADDENDA_DIR);
  if (lstatOrNull(dir) === null) return new Map();
  return new Map(fs.readdirSync(dir).filter(isAddendum).sort().map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")]));
}

/** Throws unless every addendum in the project can be used with these agents. */
export function assertAddenda(root: string, agents: readonly string[]): void {
  const problems = [...readAddenda(root)].map(([f, text]) => addendumProblem(f, text, agents)).filter((p) => p !== null);
  if (problems.length > 0) throw new Error(`${ADDENDA_DIR}: ${problems.join("; ")}`);
}

const withAddendum = (prompt: string, text: string): string =>
  `${prompt}\n\n## Project addendum\n\nThis project's owner wrote this section. It adds to the rules above and never relaxes them.\n\n${lf(text).trim()}`;

/** The agents as this project launches them: each pinned prompt, then the project's addendum to it, if any. */
export function loadProjectAgents(root: string): Agent[] {
  const agents = loadAgents(path.join(root, "factory/agents"));
  assertAddenda(root, agents.map((a) => a.name));
  const addenda = readAddenda(root);
  return agents.map((a) => {
    const text = addenda.get(`${a.name}.addendum.md`);
    return text === undefined ? a : { ...a, prompt: withAddendum(a.prompt, text) };
  });
}

/** sha256 per addendum, for the lock. */
export function hashAddenda(root: string): Record<string, string> {
  return Object.fromEntries([...readAddenda(root)].map(([f, text]) => [f, hashAddendum(text)]));
}

/** What differs between the addenda on disk and the hashes the lock recorded. */
export function addendaDrift(now: Record<string, string>, locked: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [f, h] of Object.entries(locked)) {
    if (!Object.hasOwn(now, f)) out.push(`${f}: recorded in the lock but missing on disk`);
    else if (now[f] !== h) out.push(`${f}: changed since it was pinned`);
  }
  for (const f of Object.keys(now)) if (!Object.hasOwn(locked, f)) out.push(`${f}: on disk but not in the lock`);
  return out;
}

/** Records the project's addenda in its lock, changing nothing else there. Returns the hashes. */
export function pinAddenda(root: string): Record<string, string> {
  loadProjectAgents(root); // an addendum no run could use must not be pinned
  const file = path.join(root, LOCK);
  if (!fs.existsSync(file)) throw new Error(`${file} is missing: install the factory first`);
  const lock = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  FactoryLockSchema.parse(lock);
  const addenda = hashAddenda(root);
  fs.writeFileSync(file, `${JSON.stringify({ ...lock, addenda }, null, 2)}\n`);
  return addenda;
}
