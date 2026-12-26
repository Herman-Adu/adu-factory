// Links in a worktree that lead out of it, to a shared folder in the main checkout for example. On Windows
// `git worktree remove` follows a junction and deletes what is on the other side, so they go first.

import fs from "node:fs";
import path from "node:path";

import { gitRaw, NO_HOOKS } from "./git.mjs";
import { failure, isInside } from "./lib.mjs";

/** Every link under `dir`, found without following any, which readdir's own `recursive` does with a junction. All of the
 *  tree: a package manager can link out of `node_modules` too. */
function linksUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) return [full];
    return entry.isDirectory() ? linksUnder(full) : [];
  });
}

/** Does the link lead out of `root`? One to nothing does not: there is nothing to lose behind it. */
function leadsOut(link, root) {
  try {
    return !isInside(fs.realpathSync.native(link), root);
  } catch (e) {
    return e.code !== "ENOENT" || fs.existsSync(link); // what cannot be resolved is not harmless
  }
}

/** Put back the tracked files that are gone. No hook may run, for it could make the link again. `--index` notes the new
 *  files' sizes, which line endings can change, so that git still sees a clean worktree. */
function restoreTracked(root) {
  const deleted = gitRaw(root, [...NO_HOOKS, "ls-files", "--deleted", "-z"]);
  if (deleted) gitRaw(root, [...NO_HOOKS, "checkout-index", "--index", "-z", "--stdin"], deleted);
}

/**
 * Take the links that lead out of the clean worktree `dir` away, never what they lead to. What is on disk decides, not
 * the config, which may have changed since a link was made. The worktree was clean, so a tracked file that is gone now went
 * with a link: it is put back, and the worktree stays clean. That can be a symlink of git's own, which it does not follow.
 * Throws when a link cannot be taken away or a file cannot be put back: nothing may delete the worktree then.
 * @param {string} dir
 * @param {(rel: string) => void} onGone gets each link that is gone, relative to `dir`, as it goes
 */
export function unlinkOutward(dir, onGone) {
  const root = fs.realpathSync.native(dir);
  for (const link of linksUnder(root).filter((l) => leadsOut(l, root))) {
    const rel = path.relative(root, link).split(path.sep).join("/");
    try {
      fs.unlinkSync(link);
    } catch (e) {
      throw new Error(`${rel} links to a place outside the worktree and could not be unlinked (${failure(e)}); deleting the worktree could delete what is there`);
    }
    try {
      restoreTracked(root);
    } catch (e) {
      throw new Error(`${rel} was unlinked, but the files git tracks there could not be put back (${failure(e)}); what it led to is kept`);
    }
    if (!fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) onGone(rel);
  }
}
