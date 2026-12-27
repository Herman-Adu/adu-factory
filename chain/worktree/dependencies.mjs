// The dependencies of a checkout that a pull moves: installed again when the lockfile changed. What is owed is kept in the
// git dir until an install succeeds, so a `finish` cut off after the pull, or whose install failed, makes up for it when re-run.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { git } from "./git.mjs";
import { failure } from "./lib.mjs";
import { lockfilesOf, readPackageManager } from "./package-manager.mjs";

/** Holds the commit or tree whose lockfile was installed last, as far as is known. */
const FILE = "chain-install-from";
/** How much of a failed install is shown: its end, where the managers say what went wrong. */
const SHOWN_LINES = 20;

const owedPath = (root) => path.resolve(root, git(root, ["rev-parse", "--git-path", FILE]));
const owe = (root, from) => fs.writeFileSync(owedPath(root), `${from}\n`);
const settle = (root) => fs.rmSync(owedPath(root), { force: true });
/** Against a tree with nothing in it every lockfile is a change. */
const emptyTree = (root) => git(root, ["hash-object", "-t", "tree", "--stdin"]);

/** Call it before the pull. What an earlier run still owes stays. */
export function beforePull(root) {
  if (!fs.existsSync(owedPath(root))) owe(root, git(root, ["rev-parse", "HEAD"]));
}

/**
 * Install in `root` when its lockfile is not the one it had at `beforePull`. `node_modules` is not deleted first: measured on
 * #224, pnpm brings every link in line when the lockfile changed, and repairs nothing when it did not. `npm ci` deletes it
 * itself; Yarn was not measured. Never throws: whatever goes wrong here, the pull is done.
 * @param {string} root
 * @param {(line: string) => void} say told what is about to run, since it can take minutes
 * @returns {{ ok: boolean, detail: string, output?: string } | null} null when there was nothing to install
 */
export function installAfterPull(root, say) {
  let lockfile;
  try {
    const changed = lockfilesSince(root, fs.readFileSync(owedPath(root), "utf8").trim());
    if (changed.length === 0) return settle(root) ?? null;
    [lockfile] = changed;
    const pm = readPackageManager(root);
    lockfile = changed.find((f) => lockfilesOf(pm.name).includes(f) && fs.existsSync(path.join(root, f)));
    // Another manager's leftover, or a lockfile that is gone: neither says what to install.
    if (!lockfile) return settle(root) ?? null;
    const command = pm.refresh.join(" ");
    say(`${lockfile} changed: ${command} in ${root}`);
    // From here node_modules can be half done, so it is owed even if the lockfile changes back.
    owe(root, emptyTree(root));
    // By the shell, which finds npm.cmd and the like. No time limit: the managers have their own for the network, and a stop of
    // the shell would leave them running. Cut off by hand, it is still owed.
    const r = spawnSync(command, { cwd: root, shell: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
    if (!r.error && r.status === 0) {
      settle(root);
      return { ok: true, detail: `${lockfile} changed: ran ${command}` };
    }
    const output = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.split("\n").map((l) => l.trimEnd()).filter(Boolean).slice(-SHOWN_LINES).join("\n");
    const why = r.error ? `failed: ${r.error.message}` : r.status === null ? `was stopped by ${r.signal}` : `exited ${r.status}`;
    return { ok: false, detail: `${lockfile} changed, but ${command} ${why}`, output };
  } catch (e) {
    return { ok: false, detail: `${lockfile ? `${lockfile} changed, but nothing was installed` : "could not tell whether the lockfile changed"}: ${failure(e)}` };
  }
}

/** The lockfiles that differ from those at `from`. When that cannot be read, such as after history was rewritten, all there are. */
function lockfilesSince(root, from) {
  const changed = (since) => git(root, ["diff", "--name-only", since, "HEAD", "--", ...lockfilesOf()]).split("\n").filter(Boolean);
  try {
    return changed(from);
  } catch {
    return changed(emptyTree(root));
  }
}
