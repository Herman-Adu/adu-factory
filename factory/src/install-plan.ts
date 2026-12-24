// What an install would do to the files the template owns, decided before anything is written.
//
// The rule, on a first install and on a re-install (#194): a missing file is added, a file whose text was once
// shipped is replaced, and any other file stops the install until a person accepts it by name, one file or one
// whole skill folder. "Once shipped" is the hash in the last lock, a text in the template's git history or, for a
// vendored skill, one in its upstream's: an older version is no edit. Nothing here writes to the target.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { hashText, lf, lstatOrNull } from "./agents.ts";
import { symlinkIn } from "./chain.ts";
import { FACTORY_DIRS, STATIONS, chainFiles, factoryFiles, shippedBefore } from "./chain-manifest.mjs";
import type { FactoryLock } from "./schemas.ts";

const AGENTS = "factory/agents";
const SKILLS = ".claude/skills";

/** A file install replaces with the template's text. */
export interface OwnedFile {
  from: string;
  to: string;
  text: string;
  /** From the vendored set, so its older versions are in that set's upstream. */
  vendored: boolean;
}

/** Every file and link under `rel`, with `/` separators; none when it is absent or itself a link. */
export function filesUnder(root: string, rel: string): string[] {
  const dir = path.join(root, rel);
  if (!lstatOrNull(dir)?.isDirectory()) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).replaceAll("\\", "/"))
    .sort();
}

export function ownedFiles(template: string): OwnedFile[] {
  const file = (from: string, to: string): OwnedFile => ({ from, to, text: lf(fs.readFileSync(path.join(template, from), "utf8")), vendored: from.startsWith("chain/vendor/") });
  return [
    ...chainFiles(template).filter((f) => f.kind === "owned").map((f) => file(f.from, f.to)),
    ...factoryFiles(template).map((f) => file(f, f)),
    ...filesUnder(template, AGENTS).map((f) => file(f, f)),
  ];
}

/** What was once shipped: git object ids, null when that history could not be read. */
export interface Histories {
  template: () => Set<string> | null;
  /** The texts the template had at this very path. */
  at: (rel: string) => string[];
  upstream: () => Set<string> | null;
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024, timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });

/** Every object reachable from `refs`. A text that was ever committed is one of them, wherever the file lay then. */
function objectsIn(repo: string, ...refs: string[]): Set<string> {
  return new Set(git(repo, "rev-list", "--objects", ...refs).split("\n").map((line) => line.split(" ")[0] as string));
}

/** The real histories, each read at most once and only when a file needs it. The upstream is cloned to a temporary directory. */
export function realHistories(template: string, at: Histories["at"]): Histories {
  const once = (read: () => Set<string>) => {
    let result: Set<string> | null | undefined;
    return () => {
      if (result === undefined) {
        try {
          result = read();
        } catch {
          result = null;
        }
      }
      return result;
    };
  };
  return {
    at,
    template: once(() => objectsIn(template, "HEAD")),
    upstream: once(() => {
      const { source } = JSON.parse(fs.readFileSync(path.join(template, "chain/vendor/skills/vendor.lock.json"), "utf8")) as { source: string };
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skills-upstream-"));
      try {
        git(tmp, "clone", "--bare", "--quiet", `https://github.com/${source}.git`, "upstream");
        return objectsIn(path.join(tmp, "upstream"), "--all");
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }),
  };
}

/** The id git gives this content as a file. */
function blobId(bytes: Buffer): string {
  return crypto.createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

export interface OwnedPlan {
  added: string[];
  unchanged: string[];
  /** Differs from the template, and is a text that was once shipped. */
  replaced: string[];
  /** Replaced or removed although it is not, because a person named it. */
  accepted: string[];
  /** Taken away: the template no longer has it, and its text was once shipped. */
  removed: string[];
  /** Not a text that was ever shipped, and not accepted: the install stops. */
  stopped: string[];
  /** Files among `stopped` that may only be an older upstream version, because the upstream's history could not be read. */
  unchecked: string[];
}

/** `--accept` as a person types it: Windows separators, a leading `./` and a trailing slash are the same path. */
export const acceptedPath = (typed: string): string => path.posix.normalize(typed.replaceAll("\\", "/")).replace(/\/$/, "");

const skillFolder = (rel: string): string | null => /^\.claude\/skills\/[^/]+(?=\/)/.exec(rel)?.[0] ?? null;

/**
 * A path that is a link or lies behind one is in no list: the caller has to refuse it, whatever it leads to.
 * @param retired files install takes away wherever it finds them
 * @param accept paths a person accepted, as `acceptedPath` returns them
 */
export function planOwned({ target, files, retired, lock, histories, accept }: {
  target: string;
  files: OwnedFile[];
  retired: string[];
  lock: Partial<FactoryLock> | undefined;
  histories: Histories;
  accept: string[];
}): OwnedPlan {
  const plan: OwnedPlan = { added: [], unchanged: [], replaced: [], accepted: [], removed: [], stopped: [], unchecked: [] };
  const last: Record<string, string> = { ...shippedBefore(lock ?? {}) };
  for (const [f, hash] of Object.entries(lock?.agents ?? {})) last[`${AGENTS}/${f}`] = hash;

  const judge = (rel: string, bytes: Buffer, shippedOnce: string[], vendored: boolean, inHistory: (text: string) => boolean) => {
    const text = lf(bytes.toString("utf8"));
    if (last[rel] === hashText(text) || inHistory(text)) return void shippedOnce.push(rel);
    if (accept.includes(rel) || accept.includes(skillFolder(rel) ?? rel)) return void plan.accepted.push(rel);
    plan.stopped.push(rel);
    if (vendored && histories.upstream() === null) plan.unchecked.push(rel);
  };

  const real = (rel: string) => symlinkIn(target, rel) === null;
  for (const f of files) {
    if (!real(f.to)) continue;
    const at = path.join(target, f.to);
    if (lstatOrNull(at) === null) {
      plan.added.push(f.to);
      continue;
    }
    const bytes = fs.readFileSync(at);
    if (lf(bytes.toString("utf8")) === f.text) plan.unchanged.push(f.to);
    else {
      judge(f.to, bytes, plan.replaced, f.vendored, (text) => {
        const ids = [blobId(bytes), blobId(Buffer.from(text))];
        const holds = (history: Set<string> | null) => ids.some((id) => history?.has(id));
        return holds(histories.template()) || (f.vendored && holds(histories.upstream()));
      });
    }
  }
  // factory/agents is replaced as a whole, so a file only the project has there would go too. Nothing takes the place of
  // these, so the text must be one the template had under that name: a copy of ours under a new name is the project's own.
  const shipped = new Set(files.map((f) => f.to));
  const goes = [...retired.filter((rel) => lstatOrNull(path.join(target, rel)) !== null), ...filesUnder(target, AGENTS).filter((rel) => !shipped.has(rel))].filter(real);
  for (const rel of goes) judge(rel, fs.readFileSync(path.join(target, rel)), plan.removed, false, (text) => histories.at(rel).some((old) => lf(old) === text));
  return plan;
}

/** Each accepted path that is neither one file install may replace or remove, nor one whole skill folder: a typo, or more than was looked at. */
export function unusableAccepts(accept: string[], files: OwnedFile[], plan: OwnedPlan): string[] {
  const names = new Set([...files.map((f) => f.to), ...files.map((f) => skillFolder(f.to)), ...plan.removed, ...plan.accepted, ...plan.stopped]);
  return accept.filter((a) => !names.has(a));
}

/** The repo's scripts a text names: from the root, with `./`, a variable or a `$(command)` for the root before it or not, and Windows separators too. */
const scriptsNamed = (text: string) =>
  [...text.replaceAll("\\", "/").matchAll(/(?<![\w./-])(?:\.\/|"?\$(?:\{?\w+\}?|\([^)\n]*\))"?\/)?(scripts\/[\w./-]*\w)/g)].map((m) => path.posix.normalize(m[1] as string));

/**
 * Files that belonged to stations or engine code this install replaces, and that nothing here uses: what else lies in
 * the folders the template fills, a slash command with a shipped skill's name, and the scripts an old station names.
 * Read before the install writes, while the old stations are still there. They are only named, never touched.
 * @param going files the install itself takes away
 */
export function leftBehind(target: string, files: OwnedFile[], going: string[]): string[] {
  const ours = new Set([...files.map((f) => f.to), ...going]);
  const isFile = (rel: string) => fs.statSync(path.join(target, rel), { throwIfNoEntry: false })?.isFile() === true;
  const skills = new Set(files.map((f) => skillFolder(f.to)).filter((s) => s !== null));
  const found = ["scripts/worktree", ...FACTORY_DIRS, ...skills].flatMap((dir) => filesUnder(target, dir));
  const command = (skill: string) => `.claude/commands/${path.posix.basename(skill)}.md`;
  found.push(...[...skills].map(command));
  const shippedText = new Map(files.map((f) => [f.to, f.text]));
  for (const rel of [...files.map((f) => f.to).filter((to) => STATIONS.some((s) => to.startsWith(`${SKILLS}/${s}/`))), ...STATIONS.map(command)]) {
    if (!isFile(rel)) continue;
    const text = lf(fs.readFileSync(path.join(target, rel), "utf8"));
    if (text !== shippedText.get(rel)) found.push(...scriptsNamed(text));
  }
  return [...new Set(found)].filter((rel) => !ours.has(rel) && rel.split("/")[0] !== ".." && isFile(rel)).sort();
}
