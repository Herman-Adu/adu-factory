// Is a range a pure template re-install? make-pr skips /code-review for one: the code was
// reviewed in the template, and Copilot still reviews the PR. Anything unprovable is "no".
//
// Not the hashes in factory.lock.json: a branch can edit a file and its hash together. Each
// changed file is compared with what the template, at the SHA the lock pins, would install.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { gitRaw as git } from "./git.mjs";
import { failure } from "./lib.mjs";
import { snapshot } from "./record.mjs";

export const TEMPLATE_REPO = "Herman-Adu/adu-factory";
const LOCK = "factory.lock.json";
/** Changed by a re-install or hand-off, never compared with the template. The addenda record holds only hashes: an addendum changed in the range is refused itself, and one changed earlier went through its own review. */
const IGNORED = new Set([LOCK, "factory/addenda/addenda.lock.json", "docs/STATE.md"]);
/** Refreshed wholesale by install, byte for byte. */
const COPIED_DIRS = ["factory/src", "factory/bin", "factory/dashboard", "factory/agents"];

const lf = (s) => s.replace(/\r\n/g, "\n");
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** Why the range cannot be a re-install whatever the template holds, or null. Needs no fetch. */
export function rangeRefusal(changed) {
  if (!changed.some((c) => c.path === LOCK)) return `${LOCK} is not in the range`;
  // A bumped pin with no file compared proves nothing about the template; nor does a range of
  // only deletions, which compares no content.
  if (!changed.some((c) => c.status !== "D" && !IGNORED.has(c.path))) return "no installed file was added or edited, so there is nothing to compare with the template";
  return null;
}

/**
 * Pure. @param changed {path, status: "A"|"M"|"D"}[] the range's files
 * @param shipped Map<path, text> what the template at the pinned SHA installs
 * @param starters Set<path> those of them the project may edit, which install writes only while untouched, or never installed before
 * @param read (path) => text at the range's head, null if absent
 * @param before (path) => text at the range's base, null if absent
 * @param previous Map<path, sha256 | null> what the lock before the range said was installed;
 *   null for an agent file, whose hash is not of one file's text, so its deletion is not checked;
 *   "" for a starter with no text on record, which matches no file, so it is refused
 * @returns {{ reinstall: boolean, reason: string }}
 */
export function reinstallVerdict({ changed, shipped, starters, read, before, previous }) {
  const no = rangeRefusal(changed);
  if (no) return { reinstall: false, reason: no };
  for (const { path: p, status } of changed) {
    if (IGNORED.has(p)) continue;
    if (status === "D") {
      if (previous.has(p) && !shipped.has(p)) {
        // install leaves a retired file the project edited, so a deleted one must have been untouched.
        const want = previous.get(p);
        if (want === null) continue;
        const was = before(p);
        if (was !== null && sha256(lf(was)) === want) continue;
        return { reinstall: false, reason: `${p} was edited before it was deleted, so install would have kept it` };
      }
      return { reinstall: false, reason: `${p} was deleted but the template did not retire it` };
    }
    if (!shipped.has(p)) return { reinstall: false, reason: `${p} is not a file the template installs` };
    const got = read(p);
    if (got === null || lf(got) !== lf(shipped.get(p))) return { reinstall: false, reason: `${p} differs from the template at the pinned SHA` };
    if (status === "A" && starters.has(p) && previous.has(p)) return { reinstall: false, reason: `${p} was deleted by the project, so install would have left it deleted` };
    if (status === "M" && starters.has(p)) {
      // Matching the template is not enough here: replacing the project's own edits is a change to review.
      const was = before(p);
      if (was === null || sha256(lf(was)) !== previous.get(p)) return { reinstall: false, reason: `${p} was not on record as untouched before the range, so replacing it needs a review` };
    }
  }
  return { reinstall: true, reason: "every changed file matches the template at the pinned SHA" };
}

function* files(root, rel) {
  const dir = path.join(root, rel);
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) yield* files(root, `${rel}/${e.name}`);
    else if (e.isFile()) yield `${rel}/${e.name}`;
  }
}

/** The target's origin URL, or "" with none (the manifest's `starterRepo` then falls back). */
function originUrl(cwd) {
  try {
    return git(cwd, ["remote", "get-url", "origin"]);
  } catch {
    return "";
  }
}

/** What the template checkout installs: chain files rendered, the copied directories as they are. A config is the project's own, so it is not compared. */
function shippedBy(dir, manifest, origin, lastRepo) {
  const shipped = new Map();
  for (const rel of COPIED_DIRS) for (const f of files(dir, rel)) shipped.set(f, fs.readFileSync(path.join(dir, f), "utf8"));
  const starters = new Set();
  const repo = manifest.starterRepo(manifest.repoOfRemote(origin), lastRepo);
  for (const f of manifest.chainFiles(dir)) {
    if (f.kind === "config") continue;
    const bytes = fs.readFileSync(path.join(dir, f.from));
    shipped.set(f.to, f.kind === "starter" ? manifest.render(bytes, repo) : manifest.render(bytes));
    if (f.kind === "starter") starters.add(f.to);
  }
  return { shipped, starters };
}

/** What the lock at `base` records: each file it pins (hash, or null for an agent file), and the repo name starters were filled with. */
function previousLock(cwd, base, manifest) {
  try {
    const lock = JSON.parse(git(cwd, ["show", `${base}:${LOCK}`]));
    const files = new Map();
    for (const k of Object.keys(lock.agents ?? {})) files.set(k.startsWith("factory/") ? k : `factory/agents/${k}`, null);
    for (const [k, h] of Object.entries(manifest.shippedBefore(lock))) files.set(k, h);
    return { files, repo: lock.repo ?? null };
  } catch {
    return { files: new Map(), repo: null };
  }
}

/**
 * The checked verdict for the range `base...HEAD` of the repo at `cwd`. Never throws: whatever
 * cannot be read or fetched is a "no", so the review runs.
 * @param templateUrl where the template is fetched from; defaults to the template's GitHub repo
 */
export async function checkReinstall({ cwd, base, templateUrl = `https://github.com/${TEMPLATE_REPO}.git` }) {
  let tmp = null;
  try {
    const lock = JSON.parse(git(cwd, ["show", `HEAD:${LOCK}`]));
    if (lock.template !== TEMPLATE_REPO) return { reinstall: false, reason: `${LOCK} names a template other than ${TEMPLATE_REPO}` };
    if (!/^[0-9a-f]{40}$/.test(lock.sha ?? "")) return { reinstall: false, reason: `${LOCK} has no full pinned SHA` };

    // The verdict is for HEAD alone: pending edits would reach the PR unchecked.
    if (!snapshot(cwd).clean) return { reinstall: false, reason: "the working tree has uncommitted changes; commit them, then check" };

    const changed = git(cwd, ["-c", "core.quotepath=false", "diff", "--raw", "--no-renames", `${base}...HEAD`])
      .split("\n").filter(Boolean)
      .map((l) => { const [meta, ...p] = l.split("\t"); const [, to, , , s] = meta.split(" "); const from = meta.slice(1).split(" ")[0]; return { status: s[0], path: p.join("\t"), from, to }; });
    if (changed.some((c) => !"AMD".includes(c.status))) return { reinstall: false, reason: "the range has a change that is not an add, edit or delete" };

    // Content alone cannot show a symlink, or a lost executable bit, is what the template installs.
    const odd = changed.find((c) => (c.status !== "D" && !["100644", "100755"].includes(c.to)) || (c.status === "M" && c.from !== c.to));
    if (odd) return { reinstall: false, reason: `${odd.path} is not a regular file or changed its file mode` };

    const early = rangeRefusal(changed);
    if (early) return { reinstall: false, reason: early };

    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "template-"));
    git(tmp, ["init", "-q"]);
    git(tmp, ["fetch", "-q", "--depth", "1", templateUrl, lock.sha]);
    git(tmp, ["-c", "core.symlinks=false", "checkout", "-q", "--detach", "FETCH_HEAD"]);
    if (git(tmp, ["rev-parse", "HEAD"]).trim() !== lock.sha) return { reinstall: false, reason: "the template fetched is not the pinned SHA" };

    const read = (p) => { try { return git(cwd, ["show", `HEAD:${p}`]); } catch { return null; } };
    // `base...HEAD` diffs from the merge-base, so the pre-range contents are read there too.
    const fork = git(cwd, ["merge-base", base, "HEAD"]).trim();
    const manifest = await import(pathToFileURL(path.join(tmp, "factory/src/chain-manifest.mjs")).href);
    const last = previousLock(cwd, fork, manifest);
    const { shipped, starters } = shippedBy(tmp, manifest, originUrl(cwd), last.repo);
    const before = (p) => { try { return git(cwd, ["show", `${fork}:${p}`]); } catch { return null; } };
    return reinstallVerdict({ changed, shipped, starters, read, before, previous: last.files });
  } catch (e) {
    return { reinstall: false, reason: `could not check: ${failure(e)}` };
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
