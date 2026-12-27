// The dependencies of a checkout that a pull just moved: installed again when the pull changed the lockfile.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { git } from "./git.mjs";
import { failure } from "./lib.mjs";
import { lockfilesOf, readPackageManager } from "./package-manager.mjs";

/** How much of a failed install is shown: its end, where the managers say what went wrong. */
const SHOWN_LINES = 20;

/**
 * Install in `root` when its lockfile differs from the one at `from`. `node_modules` is not deleted first: with a changed
 * lockfile the managers bring every link in line, and with an unchanged one pnpm repairs nothing, so this has to run at
 * the change (#224). Never throws: whatever goes wrong here, the pull is done.
 * @param {string} root
 * @param {string} from the commit the checkout was on before the pull
 * @returns {{ lockfile: string, command: string, problem: string | null, output?: string } | null} null when there was nothing to install
 */
export function installAfterPull(root, from) {
  let lockfile = "the lockfile";
  let command = "the install command of this repo";
  try {
    const changed = git(root, ["diff", "--name-only", from, "HEAD", "--", ...lockfilesOf()]).split("\n").filter(Boolean);
    if (changed.length === 0) return null;
    [lockfile] = changed;
    const pm = readPackageManager(root);
    // Another manager's leftover, or a lockfile that is gone: neither says what to install.
    const own = changed.find((f) => lockfilesOf(pm.name).includes(f) && fs.existsSync(path.join(root, f)));
    if (!own) return null;
    lockfile = own;
    command = pm.refresh.join(" ");
  } catch (e) {
    return { lockfile, command, problem: failure(e) };
  }
  // By the shell, which finds npm.cmd and the like. No time limit: one killed half-way leaves less than it found.
  const r = spawnSync(command, { cwd: root, shell: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  if (!r.error && r.status === 0) return { lockfile, command, problem: null };
  const output = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.split("\n").map((l) => l.trimEnd()).filter(Boolean).slice(-SHOWN_LINES).join("\n");
  return { lockfile, command, problem: r.error ? r.error.message : r.status === null ? `it was stopped by ${r.signal}` : `it exited ${r.status}`, output };
}
