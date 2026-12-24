// Install the work chain into a target repo: the engine, the station skills,
// Matt's pinned vendored set, the docs/agents starters and the chain's config.
//
// What ships, and where it lands, is factory/src/chain-manifest.mjs, the same list that
// generates the template's own copy. Owned files are replaced and hashed in the
// lock. A starter is the project's to edit, so it follows the rule dpkg has for a
// conffile: the lock holds the hash of the template's text at the last install, a file that
// still matches it is upgraded, an edited one is kept, and named while it may be behind
// the template, and a deleted one stays deleted. A config the project already has is never touched.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { chainFiles, render, settingsText, starterRepo, withStopHook } from "./chain-manifest.mjs";
import { assertRegularPath, lstatOrNull } from "./agents.ts";
import type { FactoryLock } from "./schemas.ts";

const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");

const SETTINGS = ".claude/settings.json";

/** The first component of `rel` under `root` that is a symlink (or junction), or null. A missing component is fine. */
function symlinkIn(root: string, rel: string): string | null {
  let cur = root;
  for (const part of rel.split("/")) {
    cur = path.join(cur, part);
    const st = lstatOrNull(cur);
    if (st === null) return null;
    if (st.isSymbolicLink()) return cur;
  }
  return null;
}

export interface ChainInstall {
  /** Owned files written, path to sha256 (goes in the lock). */
  files: Record<string, string>;
  /** The template text of each starter as of this install, path to sha256, edited or not (goes in the lock). */
  starterHashes: Record<string, string>;
  /** The starters that may be behind the template, deleted ones included, named or not (goes in the lock). */
  staleStarters: NonNullable<FactoryLock["staleStarters"]>;
  /** The name `{{repo}}` was filled with, or null for the placeholder (goes in the lock). */
  repo: string | null;
  starters: {
    written: string[];
    /** Untouched since an earlier install, so replaced by the template's text. */
    updated: string[];
    /** Already the template's text. */
    current: string[];
    /** The project's own, and the template has nothing new for it. */
    kept: string[];
    /** Installed before and deleted by the project, so not brought back. */
    deleted: string[];
    /** The project's own, and possibly behind the template: a person has to compare them. */
    stale: StaleStarter[];
  };
  /** worktree.config.json: the project's settings, so only ever written where absent. */
  config: "written" | "kept";
  /** Files an earlier install shipped that this template no longer does. */
  removed: string[];
  warnings: string[];
  settings: "written" | "merged" | "unchanged";
}

export interface StaleStarter {
  to: string;
  /** Its source in the template. */
  from: string;
  /** The template commit it was last known to be in line with, or null when no install has that on record. */
  since: string | null;
}

/** What the last install's lock says of the chain; empty with no lock. */
export type PreviousInstall = Partial<Pick<FactoryLock, "sha" | "chain" | "starters" | "staleStarters" | "repo">>;

/** Every file an earlier install shipped, path to sha256: what this one may have to remove. */
export const shippedBefore = (previous: PreviousInstall): Record<string, string> => ({ ...previous.chain, ...previous.starters });

/** What the lock keeps of a starter that may be behind the template. */
type StaleRecord = NonNullable<FactoryLock["staleStarters"]>[string];

/**
 * What to do with one starter: the whole rule, no file access. `record` goes in the lock while the
 * file is, or may be, behind the template, so its starting point outlives edits and deletion.
 * @param have the project's text, null if absent
 * @param text the template's text now
 * @param installed the hash of the template's text at the last install, if on record
 * @param lastNamed the record the last install left
 * @param previousSha the template commit of the last install, or null
 * @param everShipped is `have` a text the template once shipped? Asked only when `installed` is unknown
 */
function starterOutcome({ have, text, installed, lastNamed, previousSha, everShipped }: {
  have: string | null;
  text: string;
  installed: string | undefined;
  lastNamed: StaleRecord | undefined;
  previousSha: string | null;
  everShipped: (have: string) => boolean;
}): { kind: "written" | "updated" | "current" } | { kind: "kept" | "deleted"; record?: StaleRecord | undefined } | { kind: "stale"; record: StaleRecord } {
  const now = sha256(text);
  // The template may have gone back to the text the file started from: then it is no longer behind.
  const behind = lastNamed?.base === now ? undefined : lastNamed;
  if (have === null) {
    if (installed === undefined) return { kind: "written" };
    const start = lastNamed ? behind : installed === now ? undefined : { since: previousSha, base: installed };
    return { kind: "deleted", record: start && { ...start, textHash: null } };
  }
  if (have === text) return { kind: "current" };
  const textHash = sha256(have);
  if (installed === undefined ? everShipped(have) : textHash === installed || textHash === lastNamed?.base) return { kind: "updated" };
  // From here on it is the project's own text. As it was when last named (or back from being deleted), nobody has merged anything into it.
  if (lastNamed && (lastNamed.textHash === null || lastNamed.textHash === textHash)) {
    return behind ? { kind: "stale", record: { ...behind, textHash } } : { kind: "kept" };
  }
  // An edit since it was named need not have been the merge, so the older starting point stands. It may
  // have been, though, so the template going back to the starting text no longer proves the file in line.
  if (installed === now) return { kind: "kept", record: behind && { ...behind, base: null } };
  if (behind) return { kind: "stale", record: { ...behind, textHash, base: null } };
  return { kind: "stale", record: { textHash, since: installed === undefined ? null : previousSha, base: installed ?? null } };
}

/**
 * Every text the template's history holds for `from`, unrendered. For a lock from before starters
 * were hashed. Empty where history cannot be read (a shallow clone has only part of it): the file
 * is then named as stale instead of upgraded.
 */
export function templateHistory(template: string, from: string): string[] {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: template, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    return git("log", "--format=%H", "--diff-filter=AM", "--", from).split("\n").filter(Boolean).map((sha) => git("show", `${sha}:${from}`));
  } catch {
    return [];
  }
}

/**
 * @param previous what the last install's lock recorded, if there is one
 * @param repo `owner/name` of the target, for `{{repo}}` in starters; null uses the last install's name, else a placeholder
 * @param history the texts the template has shipped for a starter; asked only when the lock has no hash for it
 */
export function installChain(template: string, target: string, previous: PreviousInstall = {}, repo: string | null, history: (from: string) => string[] = () => []): ChainInstall {
  const list = chainFiles(template);
  // Everything is checked before anything is written: a symlink must stop the install, not half-apply it.
  for (const f of list) assertRegularPath(template, f.from, { required: true });
  // The destination side too: a linked `.claude/skills` or `scripts/` would carry the writes
  // (and a later cleanup) out of the target, onto files the lock never described.
  for (const rel of [...list.map((f) => f.to), SETTINGS]) {
    const link = symlinkIn(target, rel);
    if (link) throw new Error(`${link} is a symlink; the install writes real files inside the target only. Replace it with a real directory and re-run`);
  }

  const result: ChainInstall = { files: {}, starterHashes: {}, staleStarters: {}, repo: starterRepo(repo, previous.repo), starters: { written: [], updated: [], current: [], kept: [], deleted: [], stale: [] }, config: "kept", removed: [], warnings: [], settings: "unchanged" };
  const write = (rel: string, text: string) => {
    const to = path.join(target, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, text);
  };

  for (const f of list) {
    const bytes = fs.readFileSync(path.join(template, f.from));
    if (f.kind === "owned") {
      const text = render(bytes);
      write(f.to, text);
      result.files[f.to] = sha256(text);
      continue;
    }
    const text = render(bytes, result.repo);
    const at = path.join(target, f.to);
    const have = fs.existsSync(at) ? render(fs.readFileSync(at)) : null;
    if (f.kind === "config") {
      if (have !== null) continue;
      write(f.to, text);
      result.config = "written";
      continue;
    }
    result.starterHashes[f.to] = sha256(text);
    const outcome = starterOutcome({
      have, text, installed: previous.starters?.[f.to], lastNamed: previous.staleStarters?.[f.to], previousSha: previous.sha ?? null,
      // Filled with this repo's name, or with the placeholder if there was no origin yet.
      everShipped: (mine) => history(f.from).some((old) => [result.repo, null].some((name) => render(Buffer.from(old), name) === mine)),
    });
    if (outcome.kind === "written" || outcome.kind === "updated") write(f.to, text);
    if ("record" in outcome && outcome.record) result.staleStarters[f.to] = outcome.record;
    if (outcome.kind === "stale") result.starters.stale.push({ to: f.to, from: f.from, since: outcome.record.since });
    else result.starters[outcome.kind].push(f.to);
  }

  // A skill or doc the template dropped must not linger. Only a file still exactly as it was
  // installed is removed; one the project edited is reported and left.
  const shipped = new Set(list.map((f) => f.to));
  for (const [rel, hash] of Object.entries(shippedBefore(previous))) {
    if (shipped.has(rel)) continue;
    // The lock is data in the target: a path that leaves the target is never touched.
    const at = path.resolve(target, rel);
    if (path.isAbsolute(rel) || path.relative(path.resolve(target), at).split(path.sep).includes("..")) {
      result.warnings.push(`${rel} in the lock is outside the target, so it was ignored`);
      continue;
    }
    // Lexical containment is not enough: `scripts/retired` may itself be a link out of the target.
    const link = symlinkIn(target, rel);
    if (link) {
      result.warnings.push(`${rel} in the lock sits behind the symlink ${link}, so it was left in place`);
      continue;
    }
    if (!fs.existsSync(at)) continue;
    if (sha256(fs.readFileSync(at, "utf8").replace(/\r\n/g, "\n")) === hash) {
      fs.rmSync(at);
      result.removed.push(rel);
    } else {
      result.warnings.push(`${rel} is no longer shipped but was edited locally, so it was left in place`);
    }
  }

  const settingsPath = path.join(target, SETTINGS);
  const existing = fs.existsSync(settingsPath);
  let current: Record<string, unknown> = {};
  if (existing) {
    try {
      current = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    } catch {
      throw new Error(".claude/settings.json is not valid JSON, so the Stop hook cannot be merged into it; fix it and re-run");
    }
  }
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const hooks = isObject(current) ? current["hooks"] : undefined;
  if (!isObject(current) || (hooks !== undefined && (!isObject(hooks) || (hooks["Stop"] !== undefined && !Array.isArray(hooks["Stop"]))))) {
    throw new Error(".claude/settings.json is not shaped so the Stop hook can be merged into it (an object whose hooks.Stop is a list); fix it and re-run");
  }
  const merged = settingsText(withStopHook(current));
  if (!existing) {
    write(SETTINGS, merged);
    result.settings = "written";
  } else if (merged !== fs.readFileSync(settingsPath, "utf8").replace(/\r\n/g, "\n")) {
    write(SETTINGS, merged);
    result.settings = "merged";
  }
  return result;
}
