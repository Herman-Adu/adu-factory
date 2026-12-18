// What install sets up in the target repo, the only writes next to the doctor's reads. Each step is
// safe to repeat: it creates only what is missing and says what it did.
import fs from "node:fs";
import path from "node:path";

export const GITIGNORE_LINES = ["factory/jobs/"];

/** Appends the lines `.gitignore` lacks. Returns the lines it added (none on a second run). */
export function ensureGitignore(target: string, lines: string[] = GITIGNORE_LINES): string[] {
  const file = path.join(target, ".gitignore");
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const have = new Set(text.split(/\r?\n/).map((l) => l.trim()));
  const added = lines.filter((l) => !have.has(l));
  if (added.length > 0) fs.writeFileSync(file, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${added.join("\n")}\n`);
  return added;
}

/** Creates the labels the repo lacks, through `create`. Returns the names it created. */
export function ensureLabels(existing: string[], wanted: string[], create: (name: string) => void): string[] {
  const missing = [...new Set(wanted)].filter((l) => !existing.includes(l));
  for (const l of missing) create(l);
  return missing;
}
