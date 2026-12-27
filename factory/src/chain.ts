// Install the work chain into a target repo: the engine, the station skills,
// Matt's pinned vendored set, the docs/agents starters and the chain's config.
//
// What ships, and where it lands, is factory/src/chain-manifest.mjs, the same list that
// generates the template's own copy. Owned files are replaced and hashed in the
// lock. A starter is the project's to edit, so it follows the rule dpkg has for a
// conffile: the lock holds the hash of the template text it was last in line with, a file
// that still matches it is upgraded, an edited one is kept, and named while it may be
// behind the template, and a deleted one stays deleted. A config the project already has is never touched.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { readPackageManager, type PackageManager } from "../../scripts/worktree/package-manager.mjs";
import { chainFiles, factoryFiles, render, settingsText, shippedBefore, starterRepo, withChainSettings } from "./chain-manifest.mjs";
import { assertRegularPath, lstatOrNull } from "./agents.ts";
import type { FactoryLock, StarterLock } from "./schemas.ts";
import { readScripts, worktreeConfigStarter } from "./starters.ts";

const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");

const SETTINGS = ".claude/settings.json";

/** The first component of `rel` under `root` that is a symlink (or junction), or null. A missing component is fine. */
export function symlinkIn(root: string, rel: string): string | null {
  let cur = root;
  for (const part of rel.split("/")) {
    cur = path.join(cur, part);
    const st = lstatOrNull(cur);
    if (st === null) return null;
    if (st.isSymbolicLink()) return cur;
  }
  return null;
}

/** What install says of a link on a path it writes. */
export const linkProblem = (link: string) => `${link} is a symlink; the install writes real files inside the target only. Replace it with a real file or directory and re-run`;

export interface ChainInstall {
  /** Owned files written, path to sha256 (goes in the lock). */
  files: Record<string, string>;
  /** What the next install needs to judge each starter by (goes in the lock). */
  starterLock: Record<string, StarterLock>;
  /** The name `{{repo}}` was filled with, or null for the placeholder (goes in the lock). */
  repo: string | null;
  starters: {
    written: string[];
    /** Untouched since an earlier install, so replaced by the template's text. */
    updated: string[];
    /** Already the template's text. */
    current: string[];
    /** The project's own, and the template has nothing new for it, or the project edited it since that was named. */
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
export type PreviousInstall = Partial<Pick<FactoryLock, "sha" | "chain" | "factory" | "starters" | "repo">>;

/**
 * What to do with one starter, and what the lock keeps of it: the whole rule, no file access.
 * The recorded text only moves on when the file is the template's text. While it is behind,
 * edited, deleted or restored, it is judged by the same starting point.
 * @param have the project's text, null if absent
 * @param text the template's text now
 * @param last what the last install's lock holds, if anything
 * @param lastSha the template commit of that install, or null
 * @param everShipped is `have` a text the template once shipped? Asked only when no starting text is on record
 */
function starterOutcome({ have, text, last, lastSha, everShipped }: {
  have: string | null;
  text: string;
  last: StarterLock | undefined;
  lastSha: string | null;
  everShipped: (have: string) => boolean;
}): { kind: "written" | "updated" | "current" | "kept" | "deleted" | "stale"; entry: StarterLock } {
  const now = sha256(text);
  const inLine: StarterLock = { text: now };
  // The commit of the starting text is the lock's own while in line, so it is only spelled out from here on.
  const start: StarterLock = last ? { ...last, since: last.since === undefined ? lastSha : last.since } : { text: null, since: null };
  if (have === null) return last ? { kind: "deleted", entry: start } : { kind: "written", entry: inLine };
  if (have === text) return { kind: "current", entry: inLine };
  const file = sha256(have);
  if (start.text === null ? everShipped(have) : file === start.text) return { kind: "updated", entry: inLine };
  // From here on it is the project's own text. Nothing to say if the template has not moved, or if it
  // was already named for this template text and the project has edited it since.
  const { named } = start;
  if (named ? named.template === now && named.file !== file : start.text === now) return { kind: "kept", entry: start };
  return { kind: "stale", entry: { ...start, named: { file, template: now } } };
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

/** An install of the chain, decided and not yet done. */
export interface ChainPlan extends ChainInstall {
  /** Every file to write, path to text. */
  writes: Map<string, string>;
  /** What must be put right first: with any, the plan is only for showing. */
  problems: string[];
}

export function applyChain(target: string, { writes, removed }: ChainPlan): void {
  for (const [rel, text] of writes) {
    const to = path.join(target, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, text);
  }
  for (const rel of removed) fs.rmSync(path.join(target, rel));
}

/**
 * Writes nothing: whatever is wrong with the target is in `problems`, before it is touched.
 * @param lock what the last install's lock recorded, if there is one
 * @param repo `owner/name` of the target, for `{{repo}}` in starters; null uses the last install's name, else a placeholder
 * @param history the texts the template has shipped for a starter; asked only when the lock has no hash for it
 * @param pm the target's package manager, for the commands in worktree.config.json
 */
export function planChain(template: string, target: string, lock: PreviousInstall | undefined, repo: string | null, history: (from: string) => string[] = () => [], pm: PackageManager = readPackageManager(target)): ChainPlan {
  const previous = lock ?? {};
  const list = chainFiles(template);
  // Everything is checked before anything is written: a symlink must stop the install, not half-apply it.
  for (const f of list) assertRegularPath(template, f.from, { required: true });
  // The destination side too: a linked `.claude/skills` or `scripts/` would carry the writes
  // (and a later cleanup) out of the target, onto files the lock never described.
  // A starter that is itself a link, such as an AGENTS.md to CLAUDE.md, is the project's own and never written.
  const problems = new Set<string>();
  const behindLink = new Set<string>();
  const linked = new Set(list.filter((f) => f.kind === "starter" && symlinkIn(target, f.to) === path.join(target, f.to)).map((f) => f.to));
  for (const rel of [...list.map((f) => f.to), SETTINGS]) {
    const link = linked.has(rel) ? null : symlinkIn(target, rel);
    if (link) {
      problems.add(linkProblem(link));
      behindLink.add(rel);
    }
  }

  const result: ChainPlan = { problems: [], writes: new Map(), files: {}, starterLock: {}, repo: starterRepo(repo, previous.repo), starters: { written: [], updated: [], current: [], kept: [], deleted: [], stale: [] }, config: "kept", removed: [], warnings: [], settings: "unchanged" };
  const write = (rel: string, text: string) => void result.writes.set(rel, text);

  for (const f of list) {
    if (behindLink.has(f.to)) continue;
    const bytes = fs.readFileSync(path.join(template, f.from));
    if (f.kind === "owned") {
      const text = render(bytes);
      write(f.to, text);
      result.files[f.to] = sha256(text);
      continue;
    }
    if (linked.has(f.to)) {
      result.starters.kept.push(f.to);
      continue;
    }
    const text = render(bytes, result.repo);
    const at = path.join(target, f.to);
    const have = fs.existsSync(at) ? render(fs.readFileSync(at)) : null;
    if (f.kind === "config") {
      if (have !== null) continue;
      write(f.to, worktreeConfigStarter(text, pm, readScripts(target)));
      result.config = "written";
      continue;
    }
    const { kind, entry } = starterOutcome({
      have, text, last: previous.starters?.[f.to], lastSha: previous.sha ?? null,
      // Filled with this repo's name, or with the placeholder if there was no origin yet.
      everShipped: (mine) => history(f.from).some((old) => [result.repo, null].some((name) => render(Buffer.from(old), name) === mine)),
    });
    result.starterLock[f.to] = entry;
    if (kind === "written" || kind === "updated") write(f.to, text);
    if (kind === "stale") result.starters.stale.push({ to: f.to, from: f.from, since: entry.since ?? null });
    else result.starters[kind].push(f.to);
  }

  // A skill or doc the template dropped must not linger. Only a file still exactly as it was
  // installed is removed; one the project edited is reported and left.
  const shipped = new Set([...list.map((f) => f.to), ...factoryFiles(template)]);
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
      result.removed.push(rel);
    } else {
      result.warnings.push(`${rel} is no longer shipped but was edited locally, so it was left in place`);
    }
  }

  const settings = behindLink.has(SETTINGS) ? null : planSettings(path.join(target, SETTINGS));
  if (typeof settings === "string") problems.add(settings);
  else if (settings !== null) {
    result.settings = settings.outcome;
    if (settings.outcome !== "unchanged") write(SETTINGS, settings.text);
  }
  result.problems = [...problems];
  return result;
}

/** The settings with the Stop hook and the factory's allow rules in them, or why they cannot be merged in. */
function planSettings(settingsPath: string): { outcome: ChainInstall["settings"]; text: string } | string {
  const existing = fs.existsSync(settingsPath);
  let current: Record<string, unknown> = {};
  if (existing) {
    try {
      current = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    } catch {
      return ".claude/settings.json is not valid JSON, so the Stop hook and the factory's allow rules cannot be merged into it; fix it and re-run";
    }
  }
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const hooks = isObject(current) ? current["hooks"] : undefined;
  /** Can a list at `section.key` be added to? Either may be absent. */
  const takesList = (settings: Record<string, unknown>, section: string, key: string) => {
    const at = settings[section];
    return at === undefined || (isObject(at) && (at[key] === undefined || Array.isArray(at[key])));
  };
  const isGroup = (group: unknown) => isObject(group) && (group["hooks"] === undefined || (Array.isArray(group["hooks"]) && group["hooks"].every(isObject)));
  const stop = isObject(hooks) && Array.isArray(hooks["Stop"]) ? hooks["Stop"] : [];
  if (!isObject(current) || !takesList(current, "hooks", "Stop") || !stop.every(isGroup) || !takesList(current, "permissions", "allow")) {
    return ".claude/settings.json is not shaped so the Stop hook and the factory's allow rules can be merged into it (an object whose hooks.Stop is a list of hook groups and permissions.allow a list); fix it and re-run";
  }
  const text = settingsText(withChainSettings(current));
  if (!existing) return { outcome: "written", text };
  return { outcome: text === fs.readFileSync(settingsPath, "utf8").replace(/\r\n/g, "\n") ? "unchanged" : "merged", text };
}
