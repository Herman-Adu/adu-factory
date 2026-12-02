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

let cfg;
try {
  // The tree being verified supplies the steps: a branch that changes them is verified by them.
  const raw = fs.readFileSync(path.join(git("rev-parse", "--show-toplevel"), "worktree.config.json"), "utf8");
  cfg = parseConfig(JSON.parse(raw));
} catch (e) {
  console.error(`verify: ${e.message}`);
  process.exit(2);
}

// Lives in the worktree's git dir, never committed. A new commit changes HEAD, so the tick
// goes stale by itself.
const marker = path.join(git("rev-parse", "--absolute-git-dir"), "verify.json");
const npm = process.env.npm_execpath; // set when invoked through `npm run`

const runStep = (name, env) => {
  const opts = { stdio: "inherit", env: { ...process.env, ...env } };
  const res = npm
    ? spawnSync(process.execPath, [npm, "run", name], opts)
    : spawnSync("npm", ["run", name], { ...opts, shell: true });
  return res.status;
};

const res = runVerify({ steps: cfg.verify.steps, env: cfg.verify.env, runStep, marker, head: git("rev-parse", "HEAD"), log: console.log, logError: console.error });
process.exit(res.status);
