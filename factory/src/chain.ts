// Install the work chain into a target repo: the engine, the station skills,
// Matt's pinned vendored set and the docs/agents starters.
//
// What ships, and where it lands, is factory/src/chain-manifest.mjs, the same list that
// generates the template's own copy. Owned files are replaced and hashed in the
// lock; starters, and any config the project already has, are never overwritten.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { chainFiles, render, settingsText, withStopHook } from "./chain-manifest.mjs";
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
  starters: { written: string[]; kept: string[] };
  /** Files an earlier install shipped that this template no longer does. */
  removed: string[];
  warnings: string[];
  settings: "written" | "merged" | "unchanged";
}

/**
 * @param previous the lock's `chain` section from the last install, if any
 * @param repo `owner/name` of the target, for `{{repo}}` in starters; null leaves a placeholder
 */
export function installChain(template: string, target: string, previous: Record<string, string> | undefined, repo: string | null): ChainInstall {
  const list = chainFiles(template);
  // Everything is checked before anything is written: a symlink must stop the install, not half-apply it.
  for (const f of list) assertRegularPath(template, f.from, { required: true });
  // The destination side too: a linked `.claude/skills` or `scripts/` would carry the writes
  // (and a later cleanup) out of the target, onto files the lock never described.
  for (const rel of [...list.map((f) => f.to), SETTINGS]) {
    const link = symlinkIn(target, rel);
    if (link) throw new Error(`${link} is a symlink; the install writes real files inside the target only. Replace it with a real directory and re-run`);
  }

  const result: ChainInstall = { files: {}, starters: { written: [], kept: [] }, removed: [], warnings: [], settings: "unchanged" };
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
    } else if (fs.existsSync(path.join(target, f.to))) {
      result.starters.kept.push(f.to);
    } else {
      write(f.to, render(bytes, repo ?? "<owner>/<repo>"));
      result.starters.written.push(f.to);
    }
  }

  // A skill the template dropped must not linger. Only a file still exactly as it was
  // installed is removed; one the project edited is reported and left.
  for (const [rel, hash] of Object.entries(previous ?? {})) {
    if (rel in result.files) continue;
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

/** `owner/name` from a git remote URL, or null. */
export function repoOfRemote(url: string): string | null {
  const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}
