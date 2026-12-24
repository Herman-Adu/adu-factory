// The app-level gate for any repo that carries this chain: runs the steps listed in the
// repo's worktree.config.json under "verify", in order, and names the one that fails.
//
//   node chain/verify.mjs        (or `npm run verify`, or pnpm's or yarn's, where package.json points here)
//
// A pass is recorded for the commit it ran on, which the rung block reads (worktree/record.mjs).
// Each run first drops the last one's record, so only the latest run speaks.

import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";

import { readConfig } from "./worktree/config.mjs";
import { readPackageManager, runScript } from "./worktree/package-manager.mjs";
import { dropGate, recordGate, snapshot } from "./worktree/record.mjs";
import { runVerify } from "./worktree/verify.mjs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

let root;
let cfg;
let pm;
try {
  root = git("rev-parse", "--show-toplevel");
  // The tree being verified supplies the steps: a branch that changes them is verified by them.
  cfg = readConfig(path.join(root, "worktree.config.json"));
  pm = readPackageManager(root);
} catch (e) {
  console.error(`verify: ${e.message}`);
  process.exit(2);
}

// Set when invoked through `npm run`, and then npm runs without a shell. The others set it too, but not always to
// a file Node can run (Yarn 2 and later name a shell script), and it is whoever started this, not what the repo uses.
const npmCli = pm.name === "npm" && /[\\/]npm-cli\.js$/.test(process.env.npm_execpath ?? "") ? process.env.npm_execpath : null;

// Always from the root the config was read at: the package manager would otherwise run the scripts of
// whichever package.json is nearest the caller's directory, not the ones the config lists.
const runStep = (name, env) => {
  const opts = { stdio: "inherit", cwd: root, env: { ...process.env, ...env } };
  const [cmd, ...args] = runScript(pm, name);
  // The shell finds npm.cmd and the like on Windows. A step is a plain script name (config.mjs), so nothing needs quoting.
  const res = npmCli ? spawnSync(process.execPath, [npmCli, ...args], opts) : spawnSync([cmd, ...args].join(" "), { ...opts, shell: true });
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
