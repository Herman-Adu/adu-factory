// The dependencies of a checkout that a pull moves: installed again when the lockfile changed. What is owed is noted in the git
// dir until an install succeeds, so a `finish` cut off after the pull, or whose install failed, makes up for it when re-run.
//
// Measured on #224 with pnpm: straight after a pull that changed the lockfile, a plain install brings every link in line.
// After an install that was killed it need not: with the lockfile back as it was, pnpm calls the half-changed
// tree up to date. Deleting every node_modules first gave the same tree as a fresh install; deleting only the root's
// left a package a dependency it no longer has. `npm ci` deletes it itself; Yarn was not measured.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { git, gitPath } from "./git.mjs";
import { failure } from "./lib.mjs";
import { lockfilesOf, readPackageManager } from "./package-manager.mjs";

/** Holds the commit the checkout was on before the first pull not yet followed by an install, or UNFINISHED. */
const FILE = "chain-install-from";
const UNFINISHED = "unfinished";
/** How much of a failed install is shown: its end, where the managers say what went wrong. */
const SHOWN_LINES = 20;

// The note is a help for the next run, so a git dir that cannot be written stops neither the pull nor the install.
const attempt = (fn) => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};
const readNote = (root) => attempt(() => fs.readFileSync(gitPath(root, FILE), "utf8").trim());
const writeNote = (root, text) => attempt(() => fs.writeFileSync(gitPath(root, FILE), `${text}\n`));
const dropNote = (root) => attempt(() => fs.rmSync(gitPath(root, FILE), { force: true }));

/** Call it before the pull. What an earlier run still owes stays. */
export function beforePull(root) {
  if (!readNote(root)) attempt(() => writeNote(root, git(root, ["rev-parse", "HEAD"])));
}

/**
 * Install in `root` if its lockfile changed since `beforePull`, or if an earlier run still owes an install. Without a
 * readable note there is no telling, so it installs. Never throws: whatever goes wrong here, the pull is done.
 * @param {string} root
 * @param {(line: string) => void} say told what is about to run, since it can take minutes
 * @returns {{ ok: boolean, detail: string, output?: string } | null} null when there was nothing to install
 */
export function installAfterPull(root, say) {
  const from = readNote(root);
  let lockfile;
  let command;
  try {
    const changed = lockfilesSince(root, from);
    const pm = changed.length ? readPackageManager(root) : null;
    // Another manager's leftover, or a lockfile that is gone, does not say what to install.
    lockfile = changed.find((f) => lockfilesOf(pm.name).includes(f) && fs.existsSync(path.join(root, f)));
    if (!lockfile) {
      dropNote(root);
      return null;
    }
    command = pm.refresh.join(" ");
    if (from === UNFINISHED) deleteNodeModules(root, say);
  } catch (e) {
    return { ok: false, detail: `nothing was installed in ${root}: ${failure(e)}` };
  }
  say(`${command} in ${root}, for ${lockfile}`);
  writeNote(root, UNFINISHED);
  // By the shell, which finds npm.cmd and the like. No time limit: the managers have their own for the network, and a stop of
  // the shell would leave them running.
  const r = spawnSync(command, { cwd: root, shell: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  if (!r.error && r.status === 0) {
    dropNote(root);
    return { ok: true, detail: `ran ${command} for ${lockfile}` };
  }
  writeNote(root, UNFINISHED); // another finish may have dropped it meanwhile
  const output = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.split("\n").map((l) => l.trimEnd()).filter(Boolean).slice(-SHOWN_LINES).join("\n");
  const why = r.error ? `failed: ${r.error.message}` : r.status === null ? `was stopped by ${r.signal}` : `exited ${r.status}`;
  return { ok: false, detail: `${command} for ${lockfile} ${why}`, output };
}

/** The lockfiles that differ from those at the commit `from`; all there are when it is no commit that can be read. */
function lockfilesSince(root, from) {
  const names = lockfilesOf();
  const changed = from && from !== UNFINISHED ? attempt(() => git(root, ["diff", "--name-only", from, "HEAD", "--", ...names])) : undefined;
  return (changed ?? git(root, ["ls-files", "--", ...names])).split("\n").filter(Boolean);
}

/** Every node_modules of the root and its packages. By git's list of what is untracked, which names a folder that is untracked as a whole, such as a build's output, and not what is in it. */
function deleteNodeModules(root, say) {
  const untracked = git(root, ["ls-files", "--others", "--directory", "-z"]).split("\0");
  const found = untracked.filter((dir) => /(^|\/)node_modules\/?$/.test(dir));
  if (found.length) say(`an earlier install did not finish, so these are deleted first: ${found.join(", ")}`);
  for (const dir of found) fs.rmSync(path.join(root, dir).replace(/[\\/]$/, ""), { recursive: true, force: true, maxRetries: 3 });
}
