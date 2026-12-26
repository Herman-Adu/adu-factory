// Links in a worktree that lead out of it, a shared folder in the main checkout for example. On Windows
// `git worktree remove` follows a junction and deletes what is on the other side, so they go first.

import fs from "node:fs";
import path from "node:path";

import { git, gitRaw } from "./git.mjs";
import { failure, isInside } from "./lib.mjs";

/** Every link under `dir`, found without following any. All of the tree: a package manager links out of `node_modules` too. */
function linksUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) return [full];
    return entry.isDirectory() ? linksUnder(full) : [];
  });
}

/** Does the link lead out of `root`? One to nothing does not: there is nothing to lose behind it. */
function leaves(link, root) {
  try {
    return !isInside(fs.realpathSync.native(link), root);
  } catch (e) {
    return e.code !== "ENOENT"; // unreadable is not harmless
  }
}

/**
 * Take the links that lead out of the clean worktree `dir` away, never what they lead to. What is on disk decides, not
 * the config, which may have changed since a link was made. The files git tracks under one are put back, so that the
 * worktree is as clean as it was. Throws when a link cannot be taken away: nothing may delete the worktree then.
 * @returns {string[]} the links, relative to `dir`
 */
export function unlinkOutward(dir) {
  const root = fs.realpathSync.native(dir);
  const outward = linksUnder(root).filter((link) => leaves(link, root)).map((link) => path.relative(root, link).replaceAll("\\", "/"));
  for (const rel of outward) {
    try {
      fs.unlinkSync(path.join(root, rel));
    } catch (e) {
      throw new Error(`${rel} links to a place outside the worktree and could not be unlinked (${failure(e)}); deleting the worktree could delete what is there`);
    }
    if (gitRaw(root, ["--literal-pathspecs", "ls-files", "--deleted", "--", rel])) git(root, ["--literal-pathspecs", "checkout", "--", rel]);
  }
  return outward;
}
