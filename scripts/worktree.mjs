#!/usr/bin/env node
// Worktree tool for the start-work / finish-work stations. Node, no deps.
//
//   node scripts/worktree.mjs root
//   node scripts/worktree.mjs name <issue-number>        prints the branch for an issue
//   node scripts/worktree.mjs create <branch> [base] [--no-setup]   last stdout line = absolute path; exit 3 if the ticket is labelled `no-diff`
//                                                          a branch that has a worktree is set up again: its dev server on record is stopped, the `copy` files that are
//                                                          there are kept, and `postSetup` runs. --no-setup: files only. No copies, no `postSetup`, no hook: nothing of the branch runs here
//   node scripts/worktree.mjs dev start|stop <worktree> [--port N]
//   node scripts/worktree.mjs env start|stop|status <worktree>   the repo's own app environment; status prints JSON
//   node scripts/worktree.mjs remove <branch>            stops its dev servers and environment and removes its worktree; the branch stays
//   node scripts/worktree.mjs cleanup <branch>           remove, then delete the branch
//   node scripts/worktree.mjs port                          exit 0 all free, 3 one held (names the holder)
//   node scripts/worktree.mjs gate <pr> [head-sha] [--waive-review "<reason>"]
//                                                          exit 0 only if Copilot reviewed the head (or fix-only since, or an admin's waiver for head-sha);
//                                                          with "review": "local" in worktree.config.json, only if a review is on record for it (or that waiver)
//   node scripts/worktree.mjs checks <head-sha>          exit 0 only if the checks worktree.config.json names and GitHub requires passed
//   node scripts/worktree.mjs merge-method <head-sha>    prints merge or squash, as the repo's mergeMethodCommand answers; exit 1 if it gives neither; nothing in a repo without one
//   node scripts/worktree.mjs rungs <issue>              prints the rung block from live state
//   node scripts/worktree.mjs cleared                    exit 0 only if verify and review are on record for HEAD, here, and a server or the environment has been up if the branch changed the app
//   node scripts/worktree.mjs reviewed <head-sha>        records that the review covered HEAD and every finding is settled
//   node scripts/worktree.mjs next                          prints done sprints to close, the first ready ticket, and open issues in no sprint
//   node scripts/worktree.mjs claim <issue>                 assigns the ticket to you; exit 3 if it is closed, a pull request, or held by others and not you
//   node scripts/worktree.mjs finish <issue> [--waive-review "<reason>" --head <sha>]   land the PR, tear down, print the rung block
//   node scripts/worktree.mjs reinstall [base]           exit 0 only if the range is a verified template re-install (recorded as reviewed when it is the whole branch)
//
// Worktrees are cut from origin/<base>, live in <repo-parent>/worktrees/, and are
// never nested. Cleanup refuses to run from inside the tree it removes.

import { execFileSync as runSync, spawn, spawnSync as spawnRun } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { freePort, holdersOf, isAlive, killTree, listenersOn, mentionsDir, ownedListeners, ownerOf, ownsPid, processTable, waitPortFree } from "./worktree/proc.mjs";
import { claimedPorts, fillPorts, LOG_FILE, pickPorts, portLabel, readServers, serversOf, STILL_HELD, takesPort, waitHealthy, writeServers } from "./worktree/servers.mjs";
import { copilotReviewVerdict, localReviewVerdict, verdictTag } from "./worktree/gate.mjs";
import { makeBaseMerge, makeCleanMerge, makeRangeSince } from "./worktree/range.mjs";
import { clashes, readStatus, startEnvironment, stopEnvironment, wasStarted } from "./worktree/environment.mjs";
import { checkApp, recordEnvironment, recordServers, sourceOf } from "./worktree/app-check.mjs";
import { checksReader, unreported } from "./worktree/checks.mjs";
import { askMergeMethod } from "./worktree/merge-method.mjs";
import { fetchWithoutPruning, sweepStale } from "./worktree/sweep.mjs";
import { checksLimitMs, readConfig } from "./worktree/config.mjs";
import { unlinkOutward } from "./worktree/links.mjs";
import { gitPath, gitRaw, gitWithoutHooks, gitWithoutPrograms, worktreeTop } from "./worktree/git.mjs";
import { readPackageManager, runScript, withArgs } from "./worktree/package-manager.mjs";
import { beforePull, installAfterPull } from "./worktree/dependencies.mjs";
import { holdsCommit, recordedGates, recordGate, reviewedCommit, snapshot, throughBaseMerges } from "./worktree/record.mjs";
import { renderNoDiffRungs, renderRungs } from "./worktree/rungs.mjs";
import { finish, LIMITS, Stop } from "./worktree/finish.mjs";
import { checkReinstall } from "./worktree/reinstall.mjs";
import { claim, reportNext } from "./worktree/next.mjs";
import { branchFromIssue, branchPr, failure, finishedPr, isInside, isNoDiff, issueBranch, isValidBranch, logins, nestingProblem, NO_DIFF_LABEL, parseWorktrees, worktreeDir } from "./worktree/lib.mjs";

// A stalled git or gh must not outlive the wait that asked for it: every subprocess is capped at
// the time left in the current wait (finish's `waitFor` sets the deadline), and at two minutes
// when no wait is running.
const CALL_MS = 120_000;
let waitDeadline = null;
const callBudget = () => (waitDeadline === null ? CALL_MS : Math.max(1000, Math.min(CALL_MS, waitDeadline - Date.now())));
const execFileSync = (cmd, args, opts = {}) => runSync(cmd, args, { timeout: callBudget(), killSignal: "SIGKILL", ...opts });
const spawnSync = (cmd, args, opts = {}) => spawnRun(cmd, args, { timeout: callBudget(), killSignal: "SIGKILL", ...opts });

const git = (args, cwd, opts = {}) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();

// Writing or deleting a whole tree takes as long as the repo is big, and killed half-way it leaves a
// broken worktree. Neither waits on a network, so neither needs the cap.
const UNCAPPED = { timeout: 0 };

function canonicalRoot() {
  const common = path.resolve(git(["rev-parse", "--git-common-dir"]));
  return path.basename(common) === ".git" ? path.dirname(common) : common;
}

const loadConfig = (root) => {
  try {
    return readConfig(path.join(root, "worktree.config.json"));
  } catch (e) {
    die(e.message, 2);
  }
};

/** Dev servers are optional: a library repo has none. */
const requireServers = (root) => serversOf(loadConfig(root)) ?? die("worktree.config.json has no devServer or devServers, so there is nothing to start, stop or check", 2);

/** The same directory, however it is spelled: a drive letter's case, or a symlink on the way. */
const sameDir = (a, b) => {
  const real = (p) => (fs.existsSync(p) ? fs.realpathSync.native(p) : path.resolve(p));
  return real(a) === real(b);
};

const listTrees = (root) => parseWorktrees(git(["worktree", "list", "--porcelain"], root));

class Exit extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.code = code;
  }
}

/** Report and unwind to the top level. Never process.exit: it races pending fetches on Windows. */
function die(msg, code = 1) {
  console.error(`worktree: ${msg}`);
  throw new Exit(code);
}

function name(issue) {
  if (!/^[0-9]+$/.test(issue ?? "")) die("usage: name <issue-number>", 2);
  const out = execFileSync("gh", ["api", `repos/{owner}/{repo}/issues/${issue}`], { encoding: "utf8", cwd: canonicalRoot() });
  const i = JSON.parse(out);
  if (i.pull_request) die(`#${issue} is a pull request, not an issue`);
  console.log(branchFromIssue({ number: i.number, title: i.title, labels: i.labels }));
}

/** The issue when it is labelled `no-diff`, else null. Unreadable counts as unlabelled, and says so: nearly every ticket is. */
function noDiffIssue(root, number) {
  try {
    const issue = ghApi(root).get(`repos/{owner}/{repo}/issues/${number}`);
    return isNoDiff(issue) ? issue : null;
  } catch (e) {
    console.error(`worktree: could not read whether #${number} is labelled \`${NO_DIFF_LABEL}\` (${failure(e)}); going on as if it is not`);
    return null;
  }
}

/**
 * Why git has a new worktree locked until its `copy` files are there: a create cut off before that left the committed version of
 * a tracked one. Git sets the lock as it makes the worktree, so there is no moment without it, and it goes when git removes the worktree.
 */
const COPIES_OWED = "worktree.mjs create has not finished its copies";
const owesCopies = (root, dir) => listTrees(root).some((t) => t.locked === COPIES_OWED && sameDir(t.path, dir));
/** Takes that lock off, and no other. */
const unlock = (root, dir) => {
  if (owesCopies(root, dir)) git(["worktree", "unlock", dir], root);
};

async function create(...args) {
  const usage = "usage: create <branch> [base] [--no-setup]";
  let parsed;
  try {
    parsed = parseArgs({ args, options: { "no-setup": { type: "boolean", default: false } }, allowPositionals: true });
  } catch (e) {
    die(`${e.message}\n${usage}`, 2);
  }
  const [branch, baseArg, ...extra] = parsed.positionals;
  if (!branch || extra.length > 0) die(usage, 2);
  if (!isValidBranch(branch)) die(`"${branch}" does not match <type>/<issue>-<slug>`, 2);
  const root = canonicalRoot();
  const cfg = loadConfig(root);
  const base = baseArg ?? cfg.base ?? "main";
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(base)) die(`"${base}" is not a usable base branch name`, 2);
  const number = /\/(\d+)-/.exec(branch)[1];
  if (noDiffIssue(root, number)) die(`#${number} is labelled \`${NO_DIFF_LABEL}\`: its result goes on the issue, so it gets no worktree. If it does change the repo, take the label off and re-run`, 3);
  const dir = worktreeDir(root, branch);
  const bare = parsed.values["no-setup"];
  // A repo can keep its hooks and filters in the tree, and then a checkout runs the branch's own: `filesOnly` checks it out without.
  const addTree = (how, ...args) => (bare ? gitWithoutPrograms(root, ["worktree", "add", "--no-checkout", ...how, ...args], UNCAPPED) : git(["worktree", "add", ...how, ...args], root, UNCAPPED));
  const ready = (at, options) => (bare ? filesOnly(root, at) : setup(cfg, root, at, options));

  const trees = listTrees(root);
  const existing = trees.find((t) => t.branch === branch);
  if (existing) {
    // A half-finished create (e.g. npm ci failed) is finished, and a tree of an earlier session made ready again.
    if (sameDir(existing.path, root)) die(`${branch} is checked out in the main checkout, which is no worktree to set up. Give it one, then re-run create:\n  git switch ${base}\n  git worktree add --lock --reason "${COPIES_OWED}" "${dir}" ${branch}`);
    // Not only the folder: a delete can leave that behind, empty.
    if (!fs.existsSync(path.join(existing.path, ".git"))) {
      const { locked } = existing;
      // A person locks one whose folder is on a drive that is not always there.
      if (locked !== null && locked !== COPIES_OWED) die(`the checkout of ${branch} in ${existing.path} is gone, and the worktree is locked${locked && `: ${locked}`}. If it will not come back, unlock it and re-run create:\n  git worktree unlock "${existing.path}"`);
      if (fs.existsSync(existing.path) && fs.readdirSync(existing.path).length > 0) die(`the checkout of ${branch} is gone, but other files are left in ${existing.path}. Save what you need of them, then move or delete that folder and re-run create`);
      console.error(`worktree: the checkout of ${branch} is gone; making it again`);
      // Without the folder it is in, git does not know the path again and makes a second record.
      fs.mkdirSync(path.dirname(existing.path), { recursive: true });
      // Forced twice, for our own lock. Git still refuses a folder that got files since the check above.
      addTree(["--force", "--force", "--lock", "--reason", COPIES_OWED], existing.path, branch);
      return ready(existing.path, { overwrite: true });
    }
    console.error(`worktree: ${branch} already has a worktree${bare ? "" : ", running its setup again"}`);
    // An install or a cleared cache under a running server breaks both. Only one on record: without, a stop waits for whoever has the port.
    if (readServers(existing.path).length > 0) {
      const held = await devStop(path.resolve(existing.path), serversOf(cfg));
      // Most likely another app, which must not block the setup. The record stays, for whoever asks next whether the server is gone.
      writeServers(existing.path, held);
      if (held.length > 0) console.error("worktree: going on all the same; its record is kept, in case that is this worktree's server");
    }
    return ready(existing.path, { overwrite: owesCopies(root, existing.path) });
  }
  const nest = nestingProblem(dir, trees);
  if (nest) die(`refusing to nest: ${nest}`);
  if (fs.existsSync(dir)) die(`${dir} exists but is not a worktree of this repo`);

  // A first fetch of a big repo is slow, and one killed half-way starts from nothing the next time.
  git(["fetch", "origin", "--", base], root, { timeout: 600_000 });
  // Cut from origin/<base>, not the local branch: a stale local main must not matter.
  addTree(["--lock", "--reason", COPIES_OWED, "-b", branch], dir, `origin/${base}`);
  console.error(`worktree: created ${dir} from origin/${base}`);
  ready(dir, { overwrite: true });
}

/** In the git dir of a worktree made with --no-setup: its removal runs none of the repo's commands in it either. */
const filesOnlyMark = (dir) => gitPath(dir, "chain-files-only");
const isFilesOnly = (dir) => fs.existsSync(filesOnlyMark(dir));

/**
 * The checkout that `worktree add --no-checkout` left out, or a kill cut off: git writes the index last, so without one it is not done.
 * Only in a worktree create itself made, and only over nothing: a file that is there can be cut off, or somebody's work.
 * `run` works inside the worktree, where the config that applies to its branch only is seen.
 */
function checkOutOwed(root, dir, run) {
  if (!owesCopies(root, dir) || fs.existsSync(gitPath(dir, "index"))) return;
  if (fs.readdirSync(dir).some((name) => name !== ".git")) die(`the checkout of ${dir} was cut off, and what is there may not be whole. Copy what you need out of it, then delete that folder and re-run create`);
  run(dir, ["reset", "-q", "--hard", "--no-recurse-submodules"], UNCAPPED);
}

function filesOnly(root, dir) {
  checkOutOwed(root, dir, gitWithoutPrograms);
  fs.writeFileSync(filesOnlyMark(dir), "");
  unlock(root, dir);
  console.log(dir);
}

/** `overwrite`: whether a `copy` file replaces the one the worktree has. */
function setup(cfg, root, dir, { overwrite }) {
  checkOutOwed(root, dir, gitRaw);
  fs.rmSync(filesOnlyMark(dir), { force: true });
  for (const rel of cfg.copy ?? []) {
    const src = path.join(root, rel);
    if (!fs.existsSync(src)) continue;
    try {
      fs.copyFileSync(src, path.join(dir, rel), overwrite ? 0 : fs.constants.COPYFILE_EXCL);
      console.error(`worktree: copied ${rel}`);
    } catch (e) {
      if (overwrite || e.code !== "EEXIST") throw e;
      console.error(`worktree: kept ${rel}, which is there already; delete it and re-run create to copy the main checkout's`);
    }
  }
  unlock(root, dir);
  for (const [cmd, ...args] of cfg.postSetup ?? []) {
    console.error(`worktree: ${[cmd, ...args].join(" ")}`);
    try {
      execFileSync(cmd, args, { cwd: dir, stdio: ["ignore", 2, 2], shell: process.platform === "win32", timeout: 0 });
    } catch {
      die(`setup step failed: ${[cmd, ...args].join(" ")}. The worktree exists at ${dir}; fix the cause and re-run create for the same branch to resume`);
    }
  }
  console.log(dir);
}

/** Starts a line `finish` repeats, because it does not show the rest of what a cleanup prints. */
const WARNING = "worktree: warning: ";

/** Exit 0 up, 3 port belongs to someone else, 1 started but unhealthy. */
async function dev(action, dirArg, ...flags) {
  const usage = "usage: dev start|stop <worktree> [--port N]";
  if (!dirArg || !["start", "stop"].includes(action)) die(usage, 2);
  const servers = requireServers(canonicalRoot());
  const { value } = takeFlag(flags, "--port");
  const port = value === undefined ? undefined : Number(value);
  if (port !== undefined && (!Number.isInteger(port) || port < 1024 || port > 65535)) die("--port needs an integer from 1024 to 65535", 2);
  await (action === "stop" ? devStop : devStart)(path.resolve(dirArg), servers, port);
}

/** Returns the servers, as recorded, whose port something still holds that cannot be told to be ours; one that is ours and does not stop ends in exit 1. */
async function devStop(dir, servers, port) {
  const mine = readServers(dir);
  // A stop goes to the ports the servers were started on, which need not be the configured ones.
  const targets = mine.length ? [...mine] : port === undefined ? servers.services : [];
  if (port !== undefined && !targets.some((s) => s.port === port)) targets.push({ name: null, port });
  // A recorded pid may have been recycled by an unrelated process: kill it only while it is
  // provably the one recorded (`ownsPid`). The port scan below catches the rest.
  const table = processTable();
  const launchers = new Set();
  for (const pid of new Set(mine.map((s) => s.pid))) {
    if (!isAlive(pid)) continue;
    if (ownsPid(pid, dir, table, mine.find((s) => s.pid === pid).startedAt)) launchers.add(pid);
    else console.error(`worktree: pid ${pid} in the pid file is not this worktree's server any more; not killed`);
  }
  // Before the launchers die and take their path with them.
  const listeners = mine.map((s) => s.listener).filter((l) => l && ownsPid(l.pid, dir, table, l.startedAt)).map((l) => l.pid);
  const owned = new Map(targets.map((s) => [s.port, [undefined, ...launchers, ...listeners].flatMap((pid) => ownedListeners(s.port, dir, { table }, pid))]));
  for (const pid of launchers) killTree(pid);

  const survivors = [];
  const held = [];
  let stuck = false;
  for (const s of targets) {
    // The pid file is only a hint: a hand-started or orphaned server has none. Find whoever
    // listens and kill it only when its command line names this worktree.
    const r = await freePort(s.port, dir, { also: owned.get(s.port) });
    // One that outlived the kill, or that took the port over from one that did not.
    const ours = (h) => r.killed.includes(h.pid) || h.chain.some((c) => mentionsDir(c.cmd, dir));
    const survivor = r.foreign.find(ours);
    if (survivor) survivors.push({ name: s.name, port: s.port, pid: survivor.pid, startedAt: (table.get(survivor.pid) ?? processTable().get(survivor.pid))?.started }); // one that came since is not in the table
    if (!r.free) {
      held.push(s);
      for (const h of r.foreign) {
        const whose = r.killed.includes(h.pid)
          ? "this worktree's server, which did not stop when told to; end it by hand and re-run"
          : ours(h) ? "another process of this worktree, which took the port over; end it, and what starts it, by hand and re-run" : "not this worktree's, left running";
        console.error(`worktree: :${portLabel(s)} ${STILL_HELD} by pid ${h.pid}, ${whose}: ${h.cmd}`);
      }
      if (r.foreign.length === 0) console.error(`worktree: :${portLabel(s)} ${STILL_HELD}, and who holds it could not be read`);
      // Or ours may be up: with nobody listed there is no telling. A stranger on the port is not ours to wait for.
      if (survivor || (r.killed.length && r.foreign.length === 0)) stuck = true;
      continue;
    }
    const what = launchers.size || r.killed.length ? "stopped" : "nothing was running";
    console.error(`worktree: dev server ${s.name ? `${s.name} ` : ""}for ${dir}: ${what}; :${s.port} is free`);
  }
  // Ours and still up: on record as the server, or the next stop could not tell whose it is.
  writeServers(dir, survivors);
  if (stuck) throw new Exit(1); // ours, and it would not die: the dir stays locked
  return held;
}

/** How much later than the record a process must have started to be another one: more than a clock is set by, as a rule. */
const PID_REUSE_MARGIN_MS = 60_000;

async function devStart(dir, servers, port) {
  if (port !== undefined && servers.services.length > 1) die("--port moves one server, and this repo has several: put {port:<service>} in the devServers command, and each worktree gets its own ports", 2);
  const root = canonicalRoot();
  const say = (list, note = "") => {
    for (const s of list) console.log(`up: ${s.name ? `${s.name} ` : ""}http://localhost:${s.port}${note}`);
  };
  let mine = readServers(dir);
  // A pid can have gone to another process since: one that started well after the record was made. Anything less certain, such as a clock that
  // was set or a start time that cannot be read, leaves the server on record: a second one beside it would be worse. So does a recorded
  // listener that still has the port.
  const table = mine.some((s) => isAlive(s.pid)) ? processTable() : new Map();
  const recycled = (s) => table.get(s.pid)?.started > s.startedAt + PID_REUSE_MARGIN_MS && !ownsPid(s.pid, dir, table, s.startedAt) && !(s.listener && listenersOn(s.port).includes(s.listener.pid));
  const runs = (s) => isAlive(s.pid) && !recycled(s);
  if (mine.length && !mine.some(runs) && (await heldPorts(mine, 0)).length) {
    // The command is gone and something still holds a port of it. If that is its server, a new record would orphan it.
    await devStop(dir, servers);
    mine = [];
  }
  let services;
  let started = false;
  if (mine.some(runs)) {
    // Never overwrite the only record of a live server: that would orphan it.
    const running = mine.map((s) => s.port).join(", ");
    if (port !== undefined && mine[0].port !== port) die(`this worktree's server is already running on :${running}; run dev stop first, or use --port ${running}`);
    services = servers.services.flatMap((s) => mine.filter((m) => m.name === s.name).map((m) => ({ ...s, port: m.port })));
    if (services.length !== servers.services.length) die(`this worktree's servers, on :${running}, are not the ones worktree.config.json lists now; run dev stop first`);
    if ((await waitHealthy(services, { tries: 1 })).length === 0) {
      recordServers(dir);
      return say(services, " (already running for this worktree)");
    }
  } else {
    services = await startServers(root, dir, servers, port);
    started = true;
  }

  // Gate on the response code, not the port: a listening socket proves nothing.
  const down = await waitHealthy(services);
  if (started) {
    recordListeners(dir);
    const strangers = answeredByOthers(dir, services.filter((s) => !down.includes(s)));
    for (const s of strangers) {
      console.error(`worktree: :${portLabel(s)} is answered by another app, as far as can be told: the command here has ended. What it printed: ${path.join(dir, LOG_FILE)}`);
      reportHolders(s.port, root);
    }
    // The record stays: if it is a server that the command left behind, a stop names it.
    if (strangers.length > 0) throw new Exit(3);
  }
  say(services.filter((s) => !down.includes(s)));
  if (down.length === 0) return recordServers(dir);
  for (const s of down) console.error(`worktree: started but not answering ${s.expect} on :${portLabel(s)}; see ${path.join(dir, LOG_FILE)}`);
  throw new Exit(1);
}

/**
 * The services that answer while the command that was to serve them is gone and nobody listening there can be tied to it: it died
 * first, and another app took the port since it was picked. Call it after `recordListeners`. While the command lives it is believed,
 * because one that starts a container is not the listener either.
 */
function answeredByOthers(dir, answering) {
  const gone = new Set(readServers(dir).filter((m) => !m.listener && !isAlive(m.pid)).map((m) => m.port));
  return answering.filter((s) => gone.has(s.port));
}

/** Add to the record who holds each port, now that the servers are up: once the command is gone nothing else may tell whose they are.
 *  A server that is replaced or binds later is not in it. With its command gone too, and no command line that names the
 *  worktree, a stop leaves that one running and prints its pid. */
function recordListeners(dir) {
  const table = processTable();
  writeServers(dir, readServers(dir).map((s) => {
    const [pid] = ownedListeners(s.port, dir, { table }, s.pid);
    return pid === undefined ? s : { ...s, listener: { pid, startedAt: table.get(pid)?.started } };
  }));
}

// What starts the command on Windows, and stays until it ends. A detached process has no console there, so
// `windowsHide` has none to hide, and the first program beneath it that wants a console opens one, in a window. So this one
// is detached, and gives the command a hidden console that all beneath it share.
// Source and not a file: this engine mostly runs from the main checkout, and a path in it would claim every worktree's server for that.
const HIDDEN_SHELL = `const child = require("child_process").spawn(process.argv.slice(1).join(" "), { shell: true, windowsHide: true, stdio: "inherit" });
child.once("error", (e) => { console.error(e.message); process.exit(1); });
child.once("exit", (code) => process.exit(code ?? 1));`;

/** Launch the command on ports nobody holds, and record it. Returns the services with the ports they got. */
async function startServers(root, dir, { command, services: configured }, port) {
  const [first] = configured;
  const takes = takesPort(command, first);
  // A `devServer` command without the placeholder gets its port as `-p`; with `devServers` the repo says where it goes.
  const append = port !== undefined && port !== first.port && !takes;
  if (append && first.name) die(`the port of ${first.name} is fixed: put {port} in the devServers command to choose it`, 2);
  const asked = port === undefined ? configured : [{ ...first, port }];
  const others = listTrees(root).map((t) => t.path).filter((t) => !sameDir(t, dir));
  const claimed = claimedPorts(others);
  const { services, taken } = await pickPorts({ command, services: asked }, claimed, { exact: port !== undefined });
  if (taken) {
    // Occupied means bound, whatever it answers: a 404 or 500 still owns the port.
    const fixed = taken.name && !takesPort(command, taken);
    const way = fixed ? `, or put {port:${taken.name}} in the devServers command to give each worktree its own` : configured.length === 1 ? ", or pass --port N" : "";
    console.error(`worktree: port ${portLabel(taken)} is in use. Stop it${way}`);
    if (claimed.includes(taken.port)) console.error(`worktree:   started by worktree ${others.find((t) => claimedPorts([t]).includes(taken.port))}`);
    reportHolders(taken.port, root);
    throw new Exit(3);
  }
  const log = fs.openSync(path.join(dir, LOG_FILE), "w");
  const [cmd, ...args] = append ? withArgs(command, ["-p", String(port)]) : fillPorts(command, services);
  const options = { cwd: dir, detached: true, stdio: ["ignore", log, log] };
  // The shell finds npm.cmd and the like.
  const child = process.platform === "win32" ? spawn(process.execPath, ["-e", HIDDEN_SHELL, cmd, ...args], options) : spawn(cmd, args, options);
  child.unref();
  const startedAt = Date.now();
  writeServers(dir, services.map((s) => ({ name: s.name, port: s.port, pid: child.pid, startedAt })));
  return services;
}

const requireEnvironment = (root) => loadConfig(root).environment ?? die("worktree.config.json has no environment, so there is nothing to start, stop or read", 2);

/** The repo's app environment for one worktree. Exit 0 done, 3 another worktree has the same address, 1 a command failed or a service is unhealthy. */
async function env(action, dirArg) {
  if (!dirArg || !["start", "stop", "status"].includes(action)) die("usage: env start|stop|status <worktree>", 2);
  const root = canonicalRoot();
  const environment = requireEnvironment(root);
  const dir = path.resolve(dirArg);
  if (action === "status") return console.log(JSON.stringify(await readStatus(environment, dir)));
  if (action === "stop") {
    const problem = await stopEnvironment(environment, dir);
    if (problem) die(`the environment of ${dir} did not stop: ${problem}`);
    return console.error(`worktree: environment of ${dir}: stopped`);
  }
  // Up already, it is not ours to stop over a clash. Unreadable counts as down: the start will show why.
  const [others, wasUp] = await Promise.all([environmentsElsewhere(root, environment, dir), readStatus(environment, dir).then((s) => s.up, () => false)]);
  const source = sourceOf(dir);
  let status;
  try {
    status = await startEnvironment(environment, dir);
  } catch (e) {
    // Two fixed ports usually clash here, in the repo's own command, which names the port and not who has it.
    for (const o of others) console.error(`worktree: up in ${o.dir}: ${o.services.map((s) => (s.url ? `${s.name} ${s.url}` : s.name)).join(", ")}`);
    die(e.message);
  }
  const clash = clashes(status.services, others);
  for (const c of clash) console.error(`worktree: ${c.name} is at ${c.url}, and so is the environment of worktree ${c.dir}. To free it: node scripts/worktree.mjs env stop "${c.dir}"`);
  if (clash.length) {
    if (wasUp) die(`the environment of ${dir} was up before this start, so it is left up`, 3);
    const problem = await stopEnvironment(environment, dir);
    console.error(`worktree: the environment of ${dir} was ${problem ? `not stopped again: ${problem}` : "stopped again"}`);
    throw new Exit(3);
  }
  if (!status.up) die(`environment.start ended well, but environment.status says the environment of ${dir} is not up`);
  const bad = status.services.filter((s) => ["unhealthy", "starting"].includes(s.health));
  for (const s of status.services) if (!bad.includes(s)) console.log(`up: ${s.name}${s.url ? ` ${s.url}` : ""} (${s.health})`);
  for (const s of bad) console.error(`worktree: ${s.name} is ${s.health === "starting" ? "still starting" : s.health}${s.url ? ` at ${s.url}` : ""}`);
  if (bad.length) throw new Exit(1);
  recordEnvironment(dir, source);
}

/** The environments that are up in other worktrees, whoever started them: only the repo's status command knows. Not asked in one made with --no-setup. */
async function environmentsElsewhere(root, environment, dir) {
  const dirs = listTrees(root).map((t) => path.resolve(t.path)).filter((d) => fs.existsSync(d) && !sameDir(d, dir));
  const found = await Promise.all(dirs.map(async (d) => {
    try {
      if (isFilesOnly(d)) return { dir: d, up: false };
      return { dir: d, ...(await readStatus(environment, d)) };
    } catch (e) {
      console.error(`worktree: warning: could not read the environment of ${d}, so a clash with it would not be seen: ${e.message}`);
      return { dir: d, up: false };
    }
  }));
  return found.filter((o) => o.up);
}

/** Before a worktree goes: a stack left behind would be in no list. A failure stops the removal only when the engine
 *  started it; otherwise there may be none, and the command may fail only because the container engine is off. */
async function stopEnvironmentForRemoval(environment, dir) {
  const ours = wasStarted(dir);
  if (!ours && isFilesOnly(dir)) return;
  const problem = await stopEnvironment(environment, dir);
  if (!problem) return;
  if (ours) die(`the environment of ${dir} did not stop: ${problem}. Its worktree is kept; fix the cause and re-run`);
  console.error(`${WARNING}the environment of ${dir}, if it had one, may still be up. It was not started here, so its worktree is removed: ${problem}`);
}

/** Who holds a port: pid, command line, and the worktree or checkout it belongs to. */
function holderLines(port, root) {
  const dirs = listTrees(root).map((t) => t.path);
  const held = holdersOf(port);
  if (!held.length) return ["holder unknown (could not read the process table)"];
  return held.flatMap((h) => {
    const owner = ownerOf(h.chain, dirs);
    return [`pid ${h.pid}: ${h.cmd}`, `belongs to ${owner ? `worktree/checkout ${owner}` : "no known worktree or checkout"}`];
  });
}

function reportHolders(port, root) {
  for (const line of holderLines(port, root)) console.error(`worktree:   ${line}`);
}

/** Which of the services' ports are held, after `timeoutMs` for a server that is just ending. */
async function heldPorts(services, timeoutMs = 5000) {
  const free = await Promise.all(services.map((s) => waitPortFree(s.port, timeoutMs)));
  return services.filter((_, i) => !free[i]);
}

/** Exit 0 when every configured dev port is free, 3 when one is held. */
async function portStatus() {
  const root = canonicalRoot();
  const { services } = requireServers(root);
  const held = await heldPorts(services);
  for (const s of services) {
    if (!held.includes(s)) console.log(`port ${s.port} is free`);
    else {
      console.error(`worktree: port ${portLabel(s)} is held`);
      reportHolders(s.port, root);
    }
  }
  if (held.length) throw new Exit(3);
}

/** Why git would not remove this worktree however clean it is, or null: asked first, so that nothing is stopped or unlinked for a removal that cannot happen. */
function neverRemoved(root, dir) {
  if (sameDir(root, dir)) return "is the main checkout, not a worktree of it";
  if (fs.existsSync(gitPath(dir, "locked")) && !owesCopies(root, dir)) return `is locked; \`git worktree unlock "${dir}"\` first`;
  // As git decides it: a submodule's repository is kept here, or one is checked out.
  const submodules = gitWithoutPrograms(dir, ["ls-files", "--stage", "-z"], UNCAPPED).split("\0").filter((entry) => entry.startsWith("160000 ")).map((entry) => entry.slice(entry.indexOf("\t") + 1));
  if (fs.existsSync(gitPath(dir, "modules")) || submodules.some((sub) => fs.existsSync(path.join(dir, sub, ".git")))) return "has a submodule, and git removes no worktree with one; remove it by hand";
  return null;
}

/** The one removal, for finish-work and the factory: stop the branch's dev servers and environment, then remove its worktree. */
async function removeTree(root, branch) {
  const tree = listTrees(root).find((t) => t.branch === branch);
  if (!tree) {
    // A branch made before worktrees existed (or already removed): only the branch is left.
    console.error(`worktree: no worktree has ${branch}; only the branch is left`);
    // Unregistered is not removed: an earlier cleanup can fail between the two, leaving the directory.
    const left = worktreeDir(root, branch);
    if (fs.existsSync(left)) die(`${left} is still on disk although git no longer lists it; remove it by hand once nothing holds it, then re-run`);
    return;
  }
  // The refusal is the point: removing the directory the session stands in half-removes it.
  if (isInside(process.cwd(), tree.path)) {
    die(`cwd ${process.cwd()} is inside ${tree.path}. Run from the main checkout: ${root}`, 4);
  }
  const never = neverRemoved(root, tree.path);
  if (never) die(`${tree.path} ${never}`);
  const cfg = loadConfig(root);
  const servers = serversOf(cfg);
  // A repo with no server has nothing to stop, unless one is on record from before the config dropped it.
  if (servers || readServers(tree.path).length) await devStop(path.resolve(tree.path), servers);
  await stopEnvironmentForRemoval(cfg.environment, path.resolve(tree.path));
  fs.rmSync(path.join(tree.path, LOG_FILE), { force: true }); // our own state must not block removal
  // No --force: a dirty tree is refused, never destroyed.
  // Its hooks and filters can be the branch's own, and a status sets them off. A person's tree needs its filters: they made the files it has.
  const quietGit = isFilesOnly(tree.path) ? gitWithoutPrograms : gitWithoutHooks;
  const dirty = quietGit(tree.path, ["status", "--porcelain"], UNCAPPED).trim();
  if (dirty) die(`${tree.path} has uncommitted or untracked files; commit or remove them first:
${dirty}`);
  // Before anything deletes: on Windows git would follow them out of the worktree.
  unlinkOutward(tree.path, (link) => console.error(`worktree: unlinked ${link}, which leads out of the worktree; what it leads to is kept`), quietGit);
  unlock(root, tree.path);
  try {
    quietGit(root, ["worktree", "remove", tree.path], { of: tree.path, ...UNCAPPED });
  } catch (e) {
    // On Windows git can unregister the tree and then fail to delete a directory a
    // just-killed dev server still holds. Once unregistered, finish the delete with retries.
    if (listTrees(root).some((t) => t.branch === branch)) throw e;
    fs.rmSync(tree.path, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
  git(["worktree", "prune"], root);
  if (fs.existsSync(tree.path)) die(`${tree.path} is still on disk; remove it by hand once nothing holds it`);
  console.error(`worktree: removed ${tree.path}`);
}

async function remove(branch) {
  if (!branch) die("usage: remove <branch>", 2);
  await removeTree(canonicalRoot(), branch);
}

async function cleanup(branch) {
  if (!branch) die("usage: cleanup <branch>", 2);
  const root = canonicalRoot();
  await removeTree(root, branch);
  deleteBranch(root, branch);
}

/** True when a merged PR from `<owner>:<remoteBranch>` has `tip` as its head: the same proof
 *  finish-work asks for, applied to each branch the sweep would delete. Throws if unverifiable. */
function mergedPrCheck(root) {
  let owner;
  return (remoteBranch, tip) => {
    const gh = (args) => execFileSync("gh", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    owner ??= gh(["api", "repos/{owner}/{repo}", "--jq", ".owner.login"]);
    const out = gh([
      "api", "-X", "GET", "repos/{owner}/{repo}/pulls",
      "-f", `head=${owner}:${remoteBranch}`, "-f", "state=closed", "-f", "per_page=100",
    ]);
    return JSON.parse(out).some((pr) => pr.merged_at && pr.head?.sha === tip);
  };
}

function deleteBranch(root, branch) {
  try {
    git(["branch", "-d", branch], root);
    console.error(`worktree: deleted local branch ${branch}`);
  } catch (e) {
    console.error(`worktree: kept local branch ${branch} (${String(e.stderr ?? e.message).trim()})`);
  }
  // Not a blanket `fetch --prune`: that strips the tracking ref of every branch the remote
  // deleted, and a squash-merged branch needs its ref for `-d` to accept it. Sweep first.
  const inUse = new Set(listTrees(root).map((t) => t.branch).filter(Boolean));
  const swept = sweepStale({ git: (args) => git(args, root), remote: "origin", inUse, isMerged: mergedPrCheck(root) });
  for (const b of swept.deleted) console.error(`worktree: deleted merged local branch ${b}`);
  for (const k of swept.kept) console.error(`worktree: kept ${k.branch}, its remote is gone (${k.reason})`);
  fetchWithoutPruning({ git: (args) => git(args, root), remote: "origin" });
}

/** An owner waiver as the gate reads it: it needs the admin bit of whoever is authenticated. */
const withAdmin = (root, waiver) => waiver && { reason: waiver.reason, sha: waiver.sha, admin: ghApi(root).get("repos/{owner}/{repo}").permissions?.admin === true };

/** The gate's verdict for a PR head. [sha] pins the head the caller cleared. */
function gateVerdict(pr, sha, waiver) {
  const cwd = canonicalRoot();
  const { base, review } = loadConfig(cwd);
  const gh = (args) => JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8", cwd, maxBuffer: 64 * 1024 * 1024 }));
  const prData = gh([`repos/{owner}/{repo}/pulls/${pr}`]);
  const head = prData.head.sha;
  const waive = withAdmin(cwd, waiver);
  if (review === "local") {
    // The record is in the branch's worktree; with none here, nothing is on record.
    // git still lists a worktree whose folder was deleted by hand.
    const tree = listTrees(cwd).find((t) => t.branch === prData.head.ref && fs.existsSync(t.path));
    // The head may be a merge GitHub made that nobody has pulled yet.
    if (tree) git(["fetch", "--quiet", "origin", base, `refs/pull/${pr}/head`], cwd);
    return localReviewVerdict({ head, expectedHead: sha, reviewed: tree && reviewedCommit(tree.path, head, `origin/${base}`), waive });
  }
  // --slurp: one array of pages, so a long review history cannot hide the head review.
  const reviews = gh(["--paginate", "--slurp", `repos/{owner}/{repo}/pulls/${pr}/reviews?per_page=100`]).flat();
  const headParents = gh([`repos/{owner}/{repo}/commits/${head}`]).parents.map((p) => p.sha);
  // A parent is already on the base when base...parent is "behind" or "identical".
  const onBase = (parent) => ["behind", "identical"].includes(gh([`repos/{owner}/{repo}/compare/${prData.base.ref}...${parent}`]).status);
  const run = (args) => execFileSync("git", args, { encoding: "utf8", cwd, stdio: ["ignore", "pipe", "ignore"] }).trim();
  const fetchHead = () => run(["fetch", "--quiet", "origin", `refs/pull/${pr}/head`]);
  const baseMerge = makeBaseMerge({ onBase, isCleanMerge: makeCleanMerge({ run, fetchHead }) });
  // The head itself is tolerant: a git failure means no waiver. Historical merges are strict (see rangeSince).
  const mergesOnlyBase = (() => {
    try {
      return baseMerge(head, headParents);
    } catch {
      return false;
    }
  })();
  // Fix-only rule: the first-parent commits from a reviewed commit to the head. null when it is not
  // an ancestor on that line; any git failure throws, and the verdict refuses.
  const rangeSince = makeRangeSince({ run, baseMerge, head, fetchHead });
  // Supplemental and best-effort: a failed lookup never changes ok, only the advice.
  const tryPages = (route) => {
    try {
      return gh(["--paginate", "--slurp", route]);
    } catch {
      return undefined;
    }
  };
  const timeline = tryPages(`repos/{owner}/{repo}/issues/${pr}/timeline?per_page=100`)?.flat();
  const runs = tryPages(`repos/{owner}/{repo}/actions/runs?head_sha=${head}&per_page=100`)?.flatMap((page) => page.workflow_runs);
  // A fork's branch is pushed to the fork, so ask the head repository.
  const headRepo = prData.head.repo?.full_name;
  const branch = encodeURIComponent(`refs/heads/${prData.head.ref}`);
  const pushes = headRepo ? tryPages(`repos/${headRepo}/activity?ref=${branch}&per_page=100`)?.flat() : undefined;
  return copilotReviewVerdict({ reviews, head, expectedHead: sha, headParents, mergesOnlyBase, timeline, runs, pushes, pr: prData.number, rangeSince, waive });
}

/** An owner waiver is never silent: record who, why and for which head on the PR. Throws if it cannot. */
function postWaiverComment(pr, sha, reason) {
  const cwd = canonicalRoot();
  const whose = loadConfig(cwd).review === "local" ? "Local" : "Copilot";
  const user = JSON.parse(execFileSync("gh", ["api", "user"], { encoding: "utf8", cwd })).login;
  const body = `${whose} review waived by @${user} for head \`${sha}\`.\n\nReason: ${reason.trim()}\n\nThis applies to that sha only; a later push needs a new review or a new waiver.`;
  execFileSync("gh", ["api", "-X", "POST", `repos/{owner}/{repo}/issues/${pr}/comments`, "-f", `body=${body}`], { encoding: "utf8", cwd, stdio: ["ignore", "pipe", "pipe"] });
}

/** Local review mode: the PR records who passed it without a Copilot review, once per head. Throws if it cannot. */
function postLocalReviewComment(pr, sha, reviewed) {
  const cwd = canonicalRoot();
  const gh = (args) => JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8", cwd, maxBuffer: 64 * 1024 * 1024 }));
  const marker = `Local review for head \`${sha}\``;
  const seen = gh(["--paginate", "--slurp", `repos/{owner}/{repo}/issues/${pr}/comments?per_page=100`]).flat();
  if (seen.some((c) => String(c.body).startsWith(marker))) return;
  const user = gh(["user"]).login;
  const body = `${marker}, by @${user}.\n\nReason: this repo sets "review": "local" in worktree.config.json, so no Copilot review was awaited. ${reviewed === sha ? "The review on record for it" : `It only merges the base into \`${reviewed}\`, and the review on record for that commit`} is a local one (/code-review, or a verified template re-install), which is not independent of the author.\n\nThis applies to that sha only.`;
  execFileSync("gh", ["api", "-X", "POST", `repos/{owner}/{repo}/issues/${pr}/comments`, "-f", `body=${body}`], { encoding: "utf8", cwd, stdio: ["ignore", "pipe", "pipe"] });
}

/** A gate verdict, posting the waiver or local-review comment before it is let through. */
function gateWithWaiver(pr, sha, waiver) {
  const v = gateVerdict(pr, sha, waiver);
  if (v.ok && v.ownerWaived) postWaiverComment(pr, sha, waiver.reason);
  if (v.ok && v.localReview) postLocalReviewComment(pr, v.head, v.reviewed);
  return v;
}

/** Pull `--name <value>` out of an argument list. */
function takeFlag(args, flag) {
  const i = args.indexOf(flag);
  if (i === -1) return { value: undefined, rest: args };
  if (i === args.length - 1) die(`${flag} needs a value`, 2);
  return { value: args[i + 1], rest: [...args.slice(0, i), ...args.slice(i + 2)] };
}

/** Exit 0 only when the PR head is reviewed (by Copilot, or on record in local mode) or a waiver holds. [sha] pins the head the caller cleared. */
function gate(...args) {
  const { value: reason, rest } = takeFlag(args, "--waive-review");
  const [pr, sha] = rest;
  const usage = 'usage: gate <pr-number> [head-sha] [--waive-review "<reason>" (needs head-sha)]';
  if (!/^[0-9]+$/.test(pr ?? "") || (sha !== undefined && !/^[0-9a-f]{7,40}$/.test(sha)) || rest.length > 2) die(usage, 2);
  if (reason !== undefined && !/^[0-9a-f]{40}$/.test(sha ?? "")) die(`${usage}: a waiver needs the full 40-character sha`, 2);
  const v = gateWithWaiver(pr, sha, reason === undefined ? undefined : { reason, sha });
  const tag = verdictTag(v);
  console.log(`${v.ok ? "ok" : "refuse"}${tag}: ${v.reason}`);
  if (!v.ok) throw new Exit(3);
}

/** Exit 0 only when the required checks passed on the sha. The first word says whether to keep polling (`wait`) or stop (`fail`, `cancelled`). */
function checks(sha) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) die("usage: checks <full-head-sha>", 2);
  const root = canonicalRoot();
  const cfg = loadConfig(root);
  const gh = ghApi(root);
  const pr = gh.pages(`repos/{owner}/{repo}/commits/${sha}/pulls?per_page=100`).find((p) => p.state === "open" && !p.draft && p.head.sha === sha);
  const v = checksReader(gh, { base: cfg.base, named: cfg.requiredChecks, pr: pr?.number ?? null })(sha);
  console.log(`${v.state}: ${v.reason}`);
  if (v.state !== "ok") throw new Exit(3);
}

/** Every review thread of a PR. Follows the cursor: a first page of resolved threads must not hide a later open one. */
function reviewThreads(root, pr) {
  const q = "query($o:String!,$r:String!,$n:Int!,$c:String){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100,after:$c){pageInfo{hasNextPage endCursor}nodes{isResolved}}}}}";
  const nodes = [];
  for (let cursor = null, more = true; more; ) {
    const args = ["api", "graphql", "-f", `query=${q}`, "-F", "o={owner}", "-F", "r={repo}", "-F", `n=${pr}`];
    if (cursor) args.push("-F", `c=${cursor}`);
    const page = JSON.parse(execFileSync("gh", args, { encoding: "utf8", cwd: root, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 })).data.repository.pullRequest.reviewThreads;
    nodes.push(...page.nodes);
    more = page.pageInfo.hasNextPage;
    cursor = page.pageInfo.endCursor;
  }
  return nodes;
}

/** The heads on origin for an issue, name to sha: asked of origin, since a tracking ref may be missing or outlive its branch. When it does not answer, those refs are what is left. */
function headsOnOrigin(issue, root) {
  let out;
  try {
    out = git(["ls-remote", "--heads", "origin", `refs/heads/*/${issue}-*`], root);
  } catch (e) {
    console.error(`worktree: could not read the branches on origin (${failure(e)}); reporting them as last fetched`);
    out = git(["for-each-ref", "--format=%(objectname)%09%(refname)", "refs/remotes/origin"], root);
  }
  return new Map(out.split("\n").filter(Boolean).map((l) => l.split("\t")).map(([sha, ref]) => [ref.replace(/^refs\/(heads|remotes\/origin)\//, ""), sha]));
}

/** The branches of an issue, here or on origin, that have commits origin/<base> lacks, or a worktree. */
function strayBranches(issue, root, base) {
  const ofIssue = issueBranch(issue);
  const trees = new Map(listTrees(root).map((t) => [t.branch, path.resolve(t.path)]));
  const here = git(["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"], root).split("\n");
  const onOrigin = headsOnOrigin(issue, root);
  const names = new Set([...here, ...onOrigin.keys()].filter((n) => ofIssue.test(n)));
  const ahead = (name) => {
    const tips = [...(here.includes(name) ? [`refs/heads/${name}`] : []), ...(onOrigin.has(name) ? [onOrigin.get(name)] : [])];
    try {
      return Number(git(["rev-list", "--count", ...tips, "--not", `refs/remotes/origin/${base}`], root));
    } catch {
      return null; // a commit this clone has not fetched: reported as uncounted
    }
  };
  return [...names].map((name) => ({ name, ahead: ahead(name), worktree: trees.get(name) ?? null })).filter((b) => b.ahead !== 0 || b.worktree);
}

/** The rung block for an issue from live git/GitHub state. The only place the block is built. */
function rungsText(issue) {
  const root = canonicalRoot();
  const cfg = loadConfig(root);
  const { base, review } = cfg;
  const noDiff = noDiffIssue(root, issue);
  if (noDiff) {
    const repo = noDiff.repository_url.split("/repos/")[1]; // the repo that was read, so the one to close it in
    return renderNoDiffRungs({ issue, repo, base, claimedBy: logins(noDiff), closed: noDiff.state === "closed", branches: strayBranches(issue, root, base) });
  }
  const ofIssue = issueBranch(issue);
  const tree = listTrees(root).find((w) => w.branch && ofIssue.test(w.branch));
  const state = { issue, review, worktree: tree ? path.resolve(tree.path) : null, root, commitsAhead: 0, gates: { verify: false, review: false }, pr: null, threads: null, prReviewed: false, merged: false, tornDown: false };
  if (tree) {
    try {
      state.commitsAhead = Number(git(["rev-list", "--count", `origin/${base}..HEAD`], tree.path));
    } catch {
      state.commitsAhead = 0;
    }
  }
  try {
    const { get, pages } = ghApi(root);
    const pr = tree ? branchPr(get(`repos/{owner}/{repo}/pulls?head={owner}:${tree.branch}&state=all`)) : finishedPr(pages("repos/{owner}/{repo}/pulls?state=all&per_page=100"), issue);
    if (pr) {
      state.pr = pr.number;
      state.merged = Boolean(pr.merged_at);
      state.headSha = pr.head.sha;
      if (!tree) {
        state.worktree = worktreeDir(root, pr.head.ref); // where it was, so the block reads as it did
        state.tornDown = !fs.existsSync(state.worktree); // unregistered is not deleted: cleanup can fail between the two
      }
      state.prReviewed = pages(`repos/{owner}/{repo}/pulls/${pr.number}/reviews?per_page=100`).some((r) => r.state !== "PENDING");
      const nodes = reviewThreads(root, pr.number);
      state.threads = { open: nodes.filter((n) => !n.isResolved).length, resolved: nodes.filter((n) => n.isResolved).length };
    }
  } catch (e) {
    console.error(`worktree: could not read all of the PR state (${failure(e)}); what is unread stays unticked or unnoted`);
  }
  try {
    state.verifyCommand = runScript(readPackageManager(tree?.path ?? root), "verify").join(" ");
  } catch (e) {
    state.verifyCommand = `the verify script, which cannot run yet: ${failure(e)}`;
  }
  if (tree) {
    try {
      const { head, clean } = snapshot(tree.path);
      state.dirty = !clean;
      // `finish` fast-forwards to the PR head before it merges, so commits only the PR has are not cleared by this record.
      state.behindPr = Boolean(state.headSha) && !state.merged && !holdsCommit(tree.path, state.headSha);
      // With a PR open, a clean merge of the base (`finish` makes one) keeps the record: it adds no work of
      // the branch's own, and the PR's checks run on the merged head. Before a PR nothing has.
      state.gates = recordedGates(tree.path, state.pr === null ? [head] : throughBaseMerges(tree.path, head, `origin/${base}`));
    } catch (e) {
      console.error(`worktree: could not read which gates are recorded (${failure(e)}); an unread one stays unticked`);
    }
    state.appMissing = appState(cfg, path.resolve(tree.path), state.gates)?.missing ?? null;
  }
  return renderRungs(state);
}

/** What `checkApp` says of a worktree. A diff that cannot be read counts as missing; a verified template re-install holds no work of the repo's own. */
function appState(cfg, dir, gates) {
  try {
    const app = checkApp(cfg, dir, `origin/${cfg.base}`);
    return app && gates.reinstall ? { changed: false, missing: null } : app;
  } catch (e) {
    return { changed: true, missing: `could not read whether the branch changed the app: ${failure(e)}` };
  }
}

/** Print the rung block. */
function rungs(issue) {
  if (!/^[0-9]+$/.test(issue ?? "")) die("usage: rungs <issue-number>", 2);
  console.log(rungsText(issue));
}

/** `gh api` run from the canonical root: raw arguments, one object, a whole list, or a write of `-f` fields. */
function ghApi(root) {
  const api = (args) => JSON.parse(execFileSync("gh", ["api", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }));
  const write = (method) => (route, fields) => api(["-X", method, route, ...fields.flatMap((f) => ["-f", f])]);
  return {
    api,
    get: (route) => api([route]),
    pages: (route) => api(["--paginate", "--slurp", route]).flat(),
    post: write("POST"),
    remove: write("DELETE"),
  };
}

/** Print what to work on next: done sprints to close, the first ready ticket, unplanned issues. */
function next() {
  console.log(reportNext(ghApi(canonicalRoot())).join("\n"));
}

/** Exit 0 claimed (or already among its assignees), 3 refused: closed, a pull request or held by others. */
function claimCmd(issue) {
  if (!/^[0-9]+$/.test(issue ?? "")) die("usage: claim <issue-number>", 2);
  const r = claim(ghApi(canonicalRoot()), issue);
  if (!r.ok) die(r.reason, 3);
  console.log(`claimed #${issue} for ${r.login}`);
}

/** Everything `finish` touches outside itself: git, gh, and this file's own commands. */
function finishEnv(root, cfg) {
  const out = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).trim();
  const tickets = ghApi(root);
  const { api, pages } = tickets;
  const here = fileURLToPath(import.meta.url);
  const dir = (d) => path.resolve(process.cwd(), d);
  return {
    base: cfg.base ?? "main",
    checksMs: checksLimitMs(cfg, LIMITS.checks),
    review: cfg.review,
    localReview: (tree, sha, waiver) => localReviewVerdict({ head: sha, reviewed: reviewedCommit(tree, sha, `origin/${cfg.base ?? "main"}`), waive: withAdmin(root, waiver) }),
    root,
    cwd: process.cwd(),
    log: (line) => console.log(line),
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    bound: (deadline) => {
      waitDeadline = deadline;
    },
    inLinkedWorktree: () => dir(out("git", ["rev-parse", "--git-dir"], process.cwd())) !== dir(out("git", ["rev-parse", "--git-common-dir"], process.cwd())),
    currentBranch: () => out("git", ["branch", "--show-current"]),
    trees: () => listTrees(root),
    api,
    pages,
    dirty: (tree) => out("git", ["-C", tree, "status", "--porcelain"]) !== "",
    head: (tree) => out("git", ["-C", tree, "rev-parse", "HEAD"]),
    pull: (tree) => out("git", ["-C", tree, "pull", "--ff-only"]),
    branchTip: (branch) => {
      try {
        return out("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
      } catch (e) {
        if (e?.status === 1) return null; // --quiet: exit 1 means the branch is absent; any other failure is unreadable
        throw e;
      }
    },
    openThreads: (pr) => reviewThreads(root, pr).filter((n) => !n.isResolved).length,
    behindBy: (base, sha) => {
      const n = api([`repos/{owner}/{repo}/compare/${base}...${sha}`]).behind_by;
      if (!Number.isInteger(n)) throw new Error(`could not read how far ${sha.slice(0, 7)} is behind ${base}`);
      return n;
    },
    updateBranch: (pr) => out("gh", ["api", "-X", "PUT", `repos/{owner}/{repo}/pulls/${pr}/update-branch`]),
    markReady: (nodeId) => {
      if (!/^[A-Za-z0-9_=-]+$/.test(nodeId ?? "")) throw new Error("the PR has no usable node id");
      out("gh", ["api", "graphql", "-f", `query=mutation{markPullRequestReadyForReview(input:{pullRequestId:"${nodeId}"}){pullRequest{isDraft}}}`]);
    },
    checksReader: (of) => checksReader(tickets, { base: cfg.base, named: cfg.requiredChecks, ...of }),
    unreported: (sha) => unreported(tickets, { base: cfg.base, named: cfg.requiredChecks }, sha),
    gate: (pr, sha, waiver) => gateWithWaiver(String(pr), sha, waiver),
    mergeMethod: async (sha) => (await repoMergeMethod(root, cfg, sha)) ?? "squash",
    merge: (pr, title, sha, method) => JSON.parse(out("gh", ["api", "-X", "PUT", `repos/{owner}/{repo}/pulls/${pr}/merge`, "-f", `merge_method=${method}`, "-f", `commit_title=${title}`, "-f", `sha=${sha}`])).sha,
    teardown: async (branch) => {
      // No limit on the whole: each step in there has its own, and a stop killed half-way leaves containers behind.
      const r = spawnSync(process.execPath, [here, "cleanup", branch], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...UNCAPPED });
      if (r.error) return { ok: false, reason: `could not run cleanup: ${r.error.message}` };
      const lines = r.stderr.split("\n").filter(Boolean);
      const kept = lines.find((l) => l.includes("kept local branch"));
      const warnings = lines.filter((l) => l.startsWith(WARNING)).map((l) => l.slice(WARNING.length));
      return { ok: r.status === 0, reason: kept ?? lines.at(-1) ?? `exit ${r.status}`, warnings };
    },
    sync: () => {
      beforePull(root);
      out("git", ["pull", "--ff-only"]);
    },
    install: () => {
      const r = installAfterPull(root, (line) => console.error(`worktree: ${line}`));
      if (r?.output) console.error(r.output);
      return r;
    },
    next: (finished) => reportNext(tickets, { finished }),
    remoteBranchGone: (branch) => out("git", ["ls-remote", "--heads", "origin", branch]) === "",
    deployStatus: (sha) => {
      const s = api([`repos/{owner}/{repo}/commits/${sha}/status`]);
      return { total: s.total_count ?? s.statuses?.length ?? 0, state: s.state };
    },
    ports: async () => {
      const services = serversOf(cfg)?.services ?? [];
      const held = await heldPorts(services);
      const holder = (s) => {
        try {
          return holderLines(s.port, root).join(" ");
        } catch (e) {
          return `could not read who holds it (${failure(e)})`; // the PR is landed, so this is a note
        }
      };
      return services.map((s) => (held.includes(s) ? { label: portLabel(s), free: false, detail: holder(s) } : { label: portLabel(s), free: true, detail: "" }));
    },
  };
}

/** Whether the config on origin/<base>, which the caller has fetched, has a `mergeMethodCommand`. */
function baseHasMergeMethodCommand(root, base) {
  try {
    return Boolean(JSON.parse(git(["show", `origin/${base}:worktree.config.json`], root)).mergeMethodCommand);
  } catch {
    return false; // no such file there, or not one this could use
  }
}

/**
 * The repo's answer for a head, against the base as it is on GitHub now, or null in a repo without the setting. The command runs
 * in the main checkout, as the config is read there: a branch does not choose how it is merged itself.
 */
async function repoMergeMethod(root, cfg, head) {
  git(["fetch", "--no-prune", "origin", "--", cfg.base], root);
  if (cfg.mergeMethodCommand === null) {
    // A checkout from before the setting would squash a PR that should be a merge, and that cannot be put right.
    if (baseHasMergeMethodCommand(root, cfg.base)) throw new Error(`origin/${cfg.base} has a mergeMethodCommand and the main checkout has none: run git pull in ${root}, or push the change that takes it out`);
    return null;
  }
  return askMergeMethod(cfg.mergeMethodCommand, { head, base: git(["rev-parse", "--verify", `origin/${cfg.base}^{commit}`], root), cwd: root });
}

/** Print how the PR with this head is to be merged. The factory asks here, so that both get one answer. */
async function mergeMethodCmd(sha) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) die("usage: merge-method <full 40-char head sha>", 2);
  const root = canonicalRoot();
  const method = await repoMergeMethod(root, loadConfig(root), sha);
  if (method === null) console.error("worktree: worktree.config.json has no mergeMethodCommand, so the caller's own default applies");
  else console.log(method);
}

/** Land the PR for an issue and tear it down, then print the rung block, whatever happened. Exit 0 done, 3 refused. */
async function finishCmd(...args) {
  const w = takeFlag(args, "--waive-review");
  const h = takeFlag(w.rest, "--head");
  const [issue] = h.rest;
  if (!/^[0-9]+$/.test(issue ?? "") || h.rest.length > 1 || (w.value === undefined) !== (h.value === undefined) || (h.value !== undefined && !/^[0-9a-f]{40}$/.test(h.value))) {
    die('usage: finish <issue-number> [--waive-review "<reason>" --head <full-head-sha>]', 2);
  }
  const waiver = w.value === undefined ? undefined : { reason: w.value, sha: h.value };
  const root = canonicalRoot();
  let code = 0;
  try {
    await finish(issue, finishEnv(root, loadConfig(root)), { waiver });
  } catch (e) {
    code = e instanceof Stop ? 3 : 1;
    console.error(`${e instanceof Stop ? "refuse" : "error"}: ${e instanceof Stop ? e.message : String(e.stderr ?? e.message ?? e).trim()}`);
    if (e.next) console.error(`next:   ${e.next}`);
  }
  try {
    console.log(`\n${rungsText(issue)}`);
  } catch (e) {
    console.error(`worktree: could not print the rung block: ${failure(e)}`);
  }
  if (code) throw new Exit(code);
}

/** What is on record for HEAD of the worktree this runs in, and whether a changed app has been up; make-pr does only what is missing. */
function cleared() {
  const { head, clean } = snapshot(process.cwd());
  const recorded = recordedGates(process.cwd(), [head]);
  console.log(`verify: ${recorded.verify ? "recorded" : "missing"}`);
  console.log(`review: ${recorded.reinstall ? "recorded (verified template re-install)" : recorded.review ? "recorded" : "missing"}`);
  const app = appState(loadConfig(canonicalRoot()), worktreeTop(process.cwd()), recorded);
  if (app) console.log(`app: ${app.missing ? `missing: ${app.missing}` : app.changed ? "has been up" : "not changed"}`);
  if (!clean) die("uncommitted changes are not covered by any record; commit them, then check");
  if (!recorded.verify || !recorded.review || app?.missing) throw new Exit(1);
}

/** The sha is typed, not read from HEAD, so a review of an older commit cannot clear a newer one. */
function reviewed(sha) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) die("usage: reviewed <full 40-char head sha>", 2);
  const { head, clean } = snapshot(process.cwd());
  if (sha !== head) die(`${sha} is not HEAD (${head}); review the commits since, then record HEAD`);
  if (!clean) die("the tree has uncommitted changes the review did not cover; commit and review them first");
  recordGate(process.cwd(), "review", sha);
  console.log(`review: recorded for ${sha}`);
}

/** Exit 0 only for a proven re-install; 1 means run /code-review, and says why. */
async function reinstall(base = "origin/main") {
  const v = await checkReinstall({ cwd: process.cwd(), base });
  console.log(`${v.reinstall ? "re-install" : "review"}: ${v.reason}`);
  if (!v.reinstall) throw new Exit(1);
  // The template reviewed this code, so nothing is left to review: but only if the range was the whole branch.
  const cwd = process.cwd();
  const fork = (ref) => git(["merge-base", ref, "HEAD"], cwd);
  try {
    if (fork(base) === fork(`origin/${loadConfig(canonicalRoot()).base}`)) recordGate(cwd, "review", git(["rev-parse", "HEAD"], cwd), "reinstall");
  } catch (e) {
    console.error(`worktree: could not record the review: ${failure(e)}`);
  }
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  if (cmd === "root") console.log(canonicalRoot());
  else if (cmd === "name") name(...rest);
  else if (cmd === "create") await create(...rest);
  else if (cmd === "dev") await dev(...rest);
  else if (cmd === "env") await env(...rest);
  else if (cmd === "remove") await remove(...rest);
  else if (cmd === "cleanup") await cleanup(...rest);
  else if (cmd === "port") await portStatus();
  else if (cmd === "gate") gate(...rest);
  else if (cmd === "checks") checks(...rest);
  else if (cmd === "merge-method") await mergeMethodCmd(...rest);
  else if (cmd === "rungs") rungs(...rest);
  else if (cmd === "cleared") cleared();
  else if (cmd === "reviewed") reviewed(...rest);
  else if (cmd === "next") next();
  else if (cmd === "claim") claimCmd(...rest);
  else if (cmd === "finish") await finishCmd(...rest);
  else if (cmd === "reinstall") await reinstall(...rest);
  else die("usage: root | name <issue> | create <branch> [base] [--no-setup] | dev start|stop <worktree> [--port N] | env start|stop|status <worktree> | remove <branch> | cleanup <branch> | port | gate <pr> [head-sha] [--waive-review <reason>] | checks <head-sha> | merge-method <head-sha> | rungs <issue> | cleared | reviewed <head-sha> | next | claim <issue> | finish <issue> [--waive-review <reason> --head <sha>] | reinstall [base]", 2);
} catch (e) {
  if (e instanceof Exit) process.exitCode = e.code;
  else {
    console.error(`worktree: ${String(e.stderr ?? e.message ?? e).trim()}`);
    process.exitCode = 1;
  }
}
