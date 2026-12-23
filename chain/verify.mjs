// The app-level gate for any repo that carries this chain: runs the steps listed in the
// repo's worktree.config.json under "verify", in order, and names the one that fails.
//
//   node chain/verify.mjs        (or `npm run verify` where package.json points here)
//
// A pass is recorded for the commit it ran on, which the rung block reads (worktree/record.mjs).
// Each run first drops the last one's record, so only the latest run speaks.

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parseConfig } from "./worktree/config.mjs";
import { dropGate, recordGate, snapshot } from "./worktree/record.mjs";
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

/** Record the pass, or say why it proves nothing about a commit. Never changes the verdict. */
function recordPass(before) {
  try {
    const after = snapshot(root);
    if (before.head !== after.head) console.log("verify: not recorded: HEAD moved while the steps ran");
    else if (!before.clean || !after.clean) console.log("verify: not recorded: the tree has uncommitted changes; commit them and run it again");
    else {
      recordGate(root, "verify", after.head);
      console.log(`verify: recorded for ${after.head}`);
    }
  } catch (e) {
    console.error(`verify: could not record the pass: ${e.message}`);
  }
}

// Fatal: if the last pass cannot be dropped, a failure now would leave it standing.
try {
  dropGate(root, "verify");
} catch (e) {
  console.error(`verify: could not drop the earlier record, so nothing ran: ${e.message}`);
  process.exit(1);
}

let before = null;
try {
  before = snapshot(root);
} catch (e) {
  console.error(`verify: the pass will not be recorded: ${e.message}`); // e.g. no commit yet
}
const res = runVerify({ steps: cfg.verify.steps, env: cfg.verify.env, runStep, log: console.log, logError: console.error });
if (res.ok && before) recordPass(before);
process.exit(res.status);
