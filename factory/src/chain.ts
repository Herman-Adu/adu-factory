// Install the work chain into a target repo: the engine, the station skills,
// Matt's pinned vendored set, the docs/agents starters and the chain's config.
//
// What ships, and where it lands, is factory/src/chain-manifest.mjs, the same list that
// generates the template's own copy. Owned files are replaced and hashed in the
// lock. A starter is the project's to edit, so it follows the rule dpkg has for a
// conffile: the lock holds the hash of the template text last installed, a file that
// still matches it is upgraded, and an edited one is kept, and named when the
// template's text has moved on. A config the project already has is never touched.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { REPO_PLACEHOLDER, chainFiles, render, settingsText, withStopHook } from "./chain-manifest.mjs";
import { assertRegularPath, lstatOrNull } from "./agents.ts";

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
  starterFiles: Record<string, string>;
  starters: {
    written: string[];
    /** Untouched since an earlier install, so replaced by the template's text. */
    updated: string[];
    /** Already the template's text. */
    current: string[];
    /** The project's own, and the template's text has not changed since the last install. Configs land here too. */
    kept: string[];
    /** The project's own, and possibly behind the template: a person has to compare them. */
    stale: StaleStarter[];
  };
  /** Files an earlier install shipped that this template no longer does. */
  removed: string[];
  warnings: string[];
  settings: "written" | "merged" | "unchanged";
}

export interface StaleStarter {
  to: string;
  /** Its source in the template. */
  from: string;
  /** What is known of the text it started from: the last install's, or nothing. */
  baseline: "last-install" | "unknown";
}

/** What the lock of the last install says it wrote. */
export interface PreviousInstall {
  chain?: Record<string, string> | undefined;
  starters?: Record<string, string> | undefined;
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
 * @param repo `owner/name` of the target, for `{{repo}}` in starters; null leaves a placeholder
 * @param history the texts the template has shipped for a starter; asked only when the lock has no hash for it
 */
export function installChain(template: string, target: string, previous: PreviousInstall | undefined, repo: string | null, history: (from: string) => string[] = () => []): ChainInstall {
  const list = chainFiles(template);
  // Everything is checked before anything is written: a symlink must stop the install, not half-apply it.
  for (const f of list) assertRegularPath(template, f.from, { required: true });
  // The destination side too: a linked `.claude/skills` or `scripts/` would carry the writes
  // (and a later cleanup) out of the target, onto files the lock never described.
  for (const rel of [...list.map((f) => f.to), SETTINGS]) {
    const link = symlinkIn(target, rel);
    if (link) throw new Error(`${link} is a symlink; the install writes real files inside the target only. Replace it with a real directory and re-run`);
  }

  const result: ChainInstall = { files: {}, starterFiles: {}, starters: { written: [], updated: [], current: [], kept: [], stale: [] }, removed: [], warnings: [], settings: "unchanged" };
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
    const text = render(bytes, repo ?? REPO_PLACEHOLDER);
    const at = path.join(target, f.to);
    const have = fs.existsSync(at) ? render(fs.readFileSync(at)) : null;
    if (f.kind === "starter") result.starterFiles[f.to] = sha256(text);
    if (have === null) {
      write(f.to, text);
      result.starters.written.push(f.to);
      continue;
    }
    if (f.kind === "config") {
      result.starters.kept.push(f.to);
      continue;
    }
    if (have === text) {
      result.starters.current.push(f.to);
      continue;
    }
    const installed = previous?.starters?.[f.to];
    // Without a hash, a text the template once shipped was not written by the project. It was
    // filled with this repo's name, or with the placeholder if there was no origin yet.
    const untouched = installed !== undefined
      ? sha256(have) === installed
      : history(f.from).some((old) => [repo ?? REPO_PLACEHOLDER, REPO_PLACEHOLDER].some((name) => render(Buffer.from(old), name) === have));
    if (untouched) {
      write(f.to, text);
      result.starters.updated.push(f.to);
    } else if (installed === sha256(text)) {
      result.starters.kept.push(f.to);
    } else {
      result.starters.stale.push({ to: f.to, from: f.from, baseline: installed === undefined ? "unknown" : "last-install" });
    }
  }

  // A skill or doc the template dropped must not linger. Only a file still exactly as it was
  // installed is removed; one the project edited is reported and left.
  const shipped = new Set(list.map((f) => f.to));
  for (const [rel, hash] of Object.entries({ ...previous?.chain, ...previous?.starters })) {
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
