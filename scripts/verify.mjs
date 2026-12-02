// The app-level gate for any repo that carries this chain: runs the steps listed in the
// repo's worktree.config.json under "verify", in order, and names the one that fails.
//
//   node chain/verify.mjs        (or `npm run verify` where package.json points here)

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parseConfig } from "./worktree/config.mjs";
import { runVerify } from "./worktree/verify.mjs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

let root;
let marker;
let cfg;
try {
  root = git("rev-parse", "--show-toplevel");
  // Lives in the worktree's git dir, never committed. A new commit changes HEAD, so the tick
  // goes stale by itself. Cleared before the config is read: a rerun that cannot even start
  // (unreadable or invalid config) must not leave an earlier success standing.
  marker = path.join(git("rev-parse", "--absolute-git-dir"), "verify.json");
  fs.rmSync(marker, { force: true });
  // The tree being verified supplies the steps: a branch that changes them is verified by them.
  cfg = parseConfig(JSON.parse(fs.readFileSync(path.join(root, "worktree.config.json"), "utf8")));
} catch (e) {
  console.error(`verify: ${e.message}`);
  process.exit(2);
}

const npm = process.env.npm_execpath; // set when invoked through `npm run`

// Always from the root the config was read at: npm would otherwise run the scripts of
// whichever package.json is nearest the caller's directory, not the ones the config lists.
const runStep = (name, env) => {
  const opts = { stdio: "inherit", cwd: root, env: { ...process.env, ...env } };
  const res = npm
    ? spawnSync(process.execPath, [npm, "run", name], opts)
    : spawnSync("npm", ["run", name], { ...opts, shell: true });
  return res.status;
};

const res = runVerify({ steps: cfg.verify.steps, env: cfg.verify.env, runStep, marker, head: git("rev-parse", "HEAD"), log: console.log, logError: console.error });
process.exit(res.status);
