// Links in a worktree that lead out of it, to a shared folder in the main checkout for example. On Windows
// `git worktree remove` follows a junction and deletes what is on the other side, so they go first.

import fs from "node:fs";
import path from "node:path";

import { gitWithoutHooks } from "./git.mjs";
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

/** The tracked files that are not on disk, by git's own spelling. */
const missing = (git, root) => git(root, ["ls-files", "--deleted", "-z"]).split("\0").filter(Boolean);

/**
 * Take the links that lead out of the clean worktree `dir` away, never what they lead to. What is on disk decides, not
 * the config, which may have changed since a link was made. The tracked files that went with a link are put back, so that
 * the worktree stays clean; that can be a symlink of git's own, which git does not follow. Throws when a link cannot be
 * taken away or a file cannot be put back: nothing may delete the worktree then.
 * @param {string} dir
 * @param {(rel: string) => void} onGone gets each link that is gone, relative to `dir`, also when this throws
 * @param {typeof gitWithoutHooks} [git] what runs git there: `gitWithoutPrograms` when nobody has reviewed the branch
 */
export function unlinkOutward(dir, onGone, git = gitWithoutHooks) {
  const root = fs.realpathSync.native(dir);
  const links = linksUnder(root).filter((link) => leadsOut(link, root));
  if (!links.length) return;
  const nameOf = (link) => path.relative(root, link).split(path.sep).join("/");
  const before = new Set(missing(git, root)); // git was told not to look at these, or the worktree would not be clean
  const taken = [];
  let stuck = null;
  for (const link of links) {
    try {
      fs.unlinkSync(link);
      taken.push(link);
    } catch (e) {
      stuck = new Error(`${nameOf(link)} links to a place outside the worktree and could not be unlinked (${failure(e)}); deleting the worktree could delete what is there`);
      break;
    }
  }
  try {
    // Also when a link is stuck, or the next run would find a worktree with changes. Nothing is written through that link:
    // what is missing behind it was missing before.
    const went = missing(git, root).filter((file) => !before.has(file));
    try {
      // `--index` notes the new files' sizes, which line endings can change, or git would see a change.
      if (went.length) git(root, ["checkout-index", "--index", "-z", "--stdin"], { input: went.join("\0") });
    } catch (e) {
      throw new Error(`the files git tracks there could not be put back (${failure(e)}), so the worktree is kept${stuck ? `; ${stuck.message}` : ""}`);
    }
  } finally {
    for (const link of taken) if (!fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) onGone(nameOf(link));
  }
  if (stuck) throw stuck;
}
