// The dependencies of a checkout that a pull moves: installed again when the lockfile changed. What is owed is noted in the git
// dir until an install succeeds, so a `finish` cut off after the pull, or whose install failed, makes up for it when re-run.
//
// Measured on #224 with pnpm: straight after a pull that changed the lockfile, a plain install brings every link in line.
// After an install that was killed it need not: with the lockfile back as it was, pnpm calls the half-changed
// tree up to date. Deleting every node_modules first gave the same tree as a fresh install; deleting only the root's
// left a package a dependency it no longer has. Whether a failed install had changed anything cannot be told, so that counts as
// unfinished too. `npm ci` deletes node_modules itself. Yarn was not measured, and is treated as pnpm.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { git, gitPath } from "./git.mjs";
import { failure, isInside } from "./lib.mjs";
import { lockfilesOf, readPackageManager } from "./package-manager.mjs";
import { isAlive, processTable } from "./proc.mjs";

/** Holds the commit the checkout was on before the first pull not yet followed by an install; or that one is
 *  unfinished, with the pid of the finish that runs it, and `again` when another came by meanwhile. */
const FILE = "chain-install-from";
const UNFINISHED = /^unfinished (\d+)( again)?$/;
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
/** Only while it says `text`: what another finish wrote since is still owed. */
const dropNote = (root, text) => attempt(() => readNote(root) === text && fs.rmSync(gitPath(root, FILE), { force: true }));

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
  const [unfinished, pid] = UNFINISHED.exec(from ?? "") ?? [];
  if (pid && isFinish(Number(pid))) {
    writeNote(root, `unfinished ${pid} again`); // it may have read an older lockfile, so it is not to settle this
    return { ok: false, detail: `nothing was installed in ${root}: another finish (pid ${pid}) is installing there now` };
  }
  let lockfile;
  let command;
  try {
    const changed = unfinished || !from ? lockfilesIn(root) : lockfilesSince(root, from);
    const pm = changed.length ? readPackageManager(root) : null;
    // Another manager's leftover, or a lockfile that is gone, does not say what to install.
    lockfile = changed.find((f) => lockfilesOf(pm.name).includes(f) && fs.existsSync(path.join(root, f)));
    if (!lockfile) {
      dropNote(root, from);
      return null;
    }
    command = pm.refresh.join(" ");
  } catch (e) {
    return { ok: false, detail: `nothing was installed in ${root}: ${failure(e)}` };
  }
  const mine = `unfinished ${process.pid}`;
  writeNote(root, mine);
  if (unfinished && !command.startsWith("npm ")) {
    try {
      deleteNodeModules(root, say);
    } catch (e) {
      return { ok: false, detail: `an earlier install in ${root} did not finish, and its node_modules, now incomplete, could not all be deleted: ${failure(e)}` };
    }
  }
  say(`${command} in ${root}, for ${lockfile}`);
  // By the shell, which finds npm.cmd and the like. No time limit: the managers have their own for the network, and a stop of
  // the shell would leave them running.
  const r = spawnSync(command, { cwd: root, shell: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  if (!r.error && r.status === 0) {
    dropNote(root, mine);
    return { ok: true, detail: `ran ${command} for ${lockfile}` };
  }
  const output = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.split("\n").map((l) => l.trimEnd()).filter(Boolean).slice(-SHOWN_LINES).join("\n");
  const why = r.error ? `failed: ${r.error.message}` : r.status === null ? `was stopped by ${r.signal}` : `exited ${r.status}`;
  return { ok: false, detail: `${command} for ${lockfile} ${why}`, output };
}

/** Whether a finish still runs as `pid`, and not another program that got the number since. Unreadable counts as yes, so that nothing is deleted under it. */
function isFinish(pid) {
  if (pid === process.pid || !isAlive(pid)) return false;
  const cmd = processTable().get(pid)?.cmd;
  return !cmd || cmd.includes("worktree.mjs");
}

const lockfilesIn = (root) => git(root, ["ls-files", "--", ...lockfilesOf()]).split("\n").filter(Boolean);

/** The lockfiles that differ from those at the commit `from`; all there are when that cannot be read. */
function lockfilesSince(root, from) {
  const changed = attempt(() => git(root, ["diff", "--name-only", from, "HEAD", "--", ...lockfilesOf()]));
  return changed === undefined ? lockfilesIn(root) : changed.split("\n").filter(Boolean);
}

/**
 * The node_modules of the root and its packages. Git lists what is untracked, and names a folder that is untracked as a whole,
 * such as a build's output, without what is in it. One of a project with a lockfile of its own stays, since the install here
 * would not bring it back, and so does one that a link leads to outside the repo.
 */
function deleteNodeModules(root, say) {
  const real = fs.realpathSync.native(root);
  const ours = (dir) => {
    if (!isInside(fs.realpathSync.native(path.join(root, path.dirname(dir))), real)) return false;
    for (let at = path.dirname(dir); at !== "."; at = path.dirname(at)) {
      if (lockfilesOf().some((f) => fs.existsSync(path.join(root, at, f)))) return false;
    }
    return true;
  };
  const untracked = git(root, ["ls-files", "--others", "--directory", "-z"]).split("\0").map((dir) => dir.replace(/\/$/, ""));
  const found = untracked.filter((dir) => path.basename(dir) === "node_modules" && ours(dir));
  if (found.length) say(`an earlier install did not finish, so these are deleted first: ${found.join(", ")}`);
  for (const dir of found) fs.rmSync(path.join(root, dir), { recursive: true, force: true, maxRetries: 3 });
}
