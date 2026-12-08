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
let cfg;
try {
  root = git("rev-parse", "--show-toplevel");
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

const res = runVerify({ steps: cfg.verify.steps, env: cfg.verify.env, runStep, log: console.log, logError: console.error });
process.exit(res.status);
