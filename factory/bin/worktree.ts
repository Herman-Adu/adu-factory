// bin/worktree: one worktree per job, cut from origin/<base>, beside the repo.
// A port of adu-dev's scripts/worktree.mjs; config comes from factory/worktree.json.
//
//   node factory/bin/worktree.ts root
//   node factory/bin/worktree.ts name <issue-number>        prints the branch for an issue
//   node factory/bin/worktree.ts create <branch> [base]     last stdout line = absolute path
//   node factory/bin/worktree.ts dev start|stop <worktree> [--port N]
//   node factory/bin/worktree.ts cleanup <branch>
//
// Cleanup refuses to run from inside the tree it removes.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { loadWorktreeConfig, mainRoot } from "../src/store.ts";
import type { WorktreeConfig } from "../src/schemas.ts";
import { fetchWithoutPruning, sweepStale } from "../src/sweep.ts";
import {
  branchFromIssue, isAlive, isInside, isPortFree, isValidBranch, killTree, nestingProblem,
  parseWorktrees, probe, worktreeDir,
} from "../src/worktree.ts";

const git = (args: string[], cwd: string) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const listTrees = (root: string) => parseWorktrees(git(["worktree", "list", "--porcelain"], root));

class Exit extends Error {
  code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

/** Report and unwind to the top level. Never process.exit: it races pending fetches on Windows. */
function die(msg: string, code = 1): never {
  console.error(`worktree: ${msg}`);
  throw new Exit(code);
}

function name(issue: string | undefined): void {
  if (!/^[0-9]+$/.test(issue ?? "")) die("usage: name <issue-number>", 2);
  const out = execFileSync("gh", ["api", `repos/{owner}/{repo}/issues/${issue}`], { encoding: "utf8", cwd: mainRoot() });
  const i = JSON.parse(out) as { number: number; title: string; labels: Array<{ name: string }>; pull_request?: unknown };
  if (i.pull_request) die(`#${issue} is a pull request, not an issue`);
  console.log(branchFromIssue({ number: i.number, title: i.title, labels: i.labels }));
}

function create(branch: string | undefined, baseArg?: string): void {
  if (!branch) die("usage: create <branch> [base]", 2);
  if (!isValidBranch(branch)) die(`"${branch}" does not match <type>/<issue>-<slug>`, 2);
  const root = mainRoot();
  const cfg = loadWorktreeConfig(root);
  const base = baseArg ?? cfg.base;
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(base)) die(`"${base}" is not a usable base branch name`, 2);
  const dir = worktreeDir(root, branch);

  const trees = listTrees(root);
  const existing = trees.find((t) => t.branch === branch);
  if (existing) {
    // Resume: a half-finished create (e.g. npm ci failed) is finished, not refused.
    console.error(`worktree: ${branch} already has a worktree, resuming setup`);
    return setup(cfg, root, existing.path);
  }
  const nest = nestingProblem(dir, trees);
  if (nest) die(`refusing to nest: ${nest}`);
  if (fs.existsSync(dir)) die(`${dir} exists but is not a worktree of this repo`);

  git(["fetch", "origin", "--", base], root);
  // Cut from origin/<base>, not the local branch: a stale local main must not matter.
  git(["worktree", "add", "-b", branch, dir, `origin/${base}`], root);
  console.error(`worktree: created ${dir} from origin/${base}`);
  setup(cfg, root, dir);
}

function setup(cfg: WorktreeConfig, root: string, dir: string): void {
  for (const rel of cfg.copy) {
    const src = path.join(root, rel);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(dir, rel));
      console.error(`worktree: copied ${rel}`);
    }
  }
  for (const [cmd, ...args] of cfg.postSetup) {
    console.error(`worktree: ${[cmd, ...args].join(" ")}`);
    try {
      execFileSync(cmd as string, args, { cwd: dir, stdio: ["ignore", 2, 2], shell: process.platform === "win32" });
    } catch {
      die(`setup step failed: ${[cmd, ...args].join(" ")}. The worktree exists at ${dir}; fix the cause and re-run create for the same branch to resume`);
    }
  }
  console.log(dir);
}

const PID_FILE = ".dev-server.json";
const LOG_FILE = ".dev-server.log";

/** Exit 0 up, 3 port belongs to someone else, 1 started but unhealthy. */
async function dev(action: string | undefined, dirArg: string | undefined, ...flags: string[]): Promise<void> {
  if (!dirArg) die("usage: dev start|stop <worktree> [--port N]", 2);
  const dir = path.resolve(dirArg);
  const cfgServer = loadWorktreeConfig(mainRoot()).devServer;
  if (cfgServer === null) die("this project has no devServer in factory/worktree.json", 2);
  const pi = flags.indexOf("--port");
  const port = pi >= 0 ? Number(flags[pi + 1]) : cfgServer.port;
  if (!Number.isInteger(port) || port < 1024) die("--port needs an integer >= 1024", 2);
  const s = { ...cfgServer, port };
  const pidFile = path.join(dir, PID_FILE);
  let mine: { pid: number; port: number } | null = null;
  try {
    mine = JSON.parse(fs.readFileSync(pidFile, "utf8")) as { pid: number; port: number };
  } catch {
    /* no state file, or unreadable: treat as not running */
  }

  if (action === "stop") {
    if (mine && isAlive(mine.pid)) killTree(mine.pid);
    fs.rmSync(pidFile, { force: true });
    console.error(`worktree: dev server stopped for ${dir}`);
    return;
  }
  if (action !== "start") die("usage: dev start|stop <worktree>", 2);

  const live = mine !== null && isAlive(mine.pid) ? mine : null;
  // Never overwrite the only record of a live server: that would orphan it.
  if (live && live.port !== s.port) {
    die(`this worktree's server is already running on :${live.port}; run dev stop first, or use --port ${live.port}`);
  }
  const ours = live !== null && live.port === s.port;
  if (ours && (await probe(s.port, s.health, s.expect))) {
    return console.log(`up: http://localhost:${s.port} (already running for this worktree)`);
  }
  // Occupied means bound, whatever it answers: a 404 or 500 still owns the port.
  if (!ours && !(await isPortFree(s.port))) {
    console.error(`worktree: port ${s.port} is in use by another process. Stop it, or pass --port N`);
    throw new Exit(3);
  }

  if (!ours) {
    const log = fs.openSync(path.join(dir, LOG_FILE), "w");
    const [cmd, ...baseArgs] = s.command;
    const args = port === cfgServer.port ? baseArgs : [...baseArgs, "--", "-p", String(port)];
    const child = spawn(cmd as string, args, {
      cwd: dir, detached: true, stdio: ["ignore", log, log],
      shell: process.platform === "win32", windowsHide: true,
    });
    child.unref();
    fs.writeFileSync(pidFile, JSON.stringify({ pid: child.pid, port: s.port }));
  }

  // Gate on the response code, not the port: a listening socket proves nothing.
  for (let i = 0; i < 60; i += 1) {
    if (await probe(s.port, s.health, s.expect)) return console.log(`up: http://localhost:${s.port}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.error(`worktree: started but not answering ${s.expect} on :${s.port}; see ${path.join(dir, LOG_FILE)}`);
  throw new Exit(1);
}

async function cleanup(branch: string | undefined): Promise<void> {
  if (!branch) die("usage: cleanup <branch>", 2);
  const root = mainRoot();
  const tree = listTrees(root).find((t) => t.branch === branch);
  if (!tree) {
    // A branch made before worktrees existed (or already removed): only the branch is left.
    console.error(`worktree: no worktree has ${branch}; removing the branch only`);
    return deleteBranch(root, branch);
  }
  // The refusal is the point: removing the directory the session stands in half-removes it.
  if (isInside(process.cwd(), tree.path)) {
    die(`cwd ${process.cwd()} is inside ${tree.path}. Run from the main checkout: ${root}`, 4);
  }
  if (loadWorktreeConfig(root).devServer !== null) await dev("stop", tree.path);
  fs.rmSync(path.join(tree.path, LOG_FILE), { force: true }); // our own state must not block removal
  // No --force: a dirty tree is refused, never destroyed.
  const dirty = git(["-C", tree.path, "status", "--porcelain"], root);
  if (dirty) die(`${tree.path} has uncommitted or untracked files; commit or remove them first:\n${dirty}`);
  try {
    git(["worktree", "remove", tree.path], root);
  } catch (e) {
    // On Windows git can unregister the tree and then fail to delete a directory a
    // just-killed dev server still holds. Once unregistered, finish the delete with retries.
    if (listTrees(root).some((t) => t.branch === branch)) throw e;
    fs.rmSync(tree.path, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
  git(["worktree", "prune"], root);
  if (fs.existsSync(tree.path)) die(`${tree.path} is still on disk; remove it by hand once nothing holds it`);
  console.error(`worktree: removed ${tree.path}`);
  deleteBranch(root, branch);
}

/** True when a merged PR from `<owner>:<remoteBranch>` has `tip` as its head: the proof a branch
 *  is done, applied to each branch the sweep would delete. Throws if unverifiable. */
function mergedPrCheck(root: string): (remoteBranch: string, tip: string) => boolean {
  let owner: string | undefined;
  const gh = (args: string[]) =>
    execFileSync("gh", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  return (remoteBranch, tip) => {
    owner ??= gh(["api", "repos/{owner}/{repo}", "--jq", ".owner.login"]);
    const out = gh([
      "api", "-X", "GET", "repos/{owner}/{repo}/pulls",
      "-f", `head=${owner}:${remoteBranch}`, "-f", "state=closed", "-f", "per_page=100",
    ]);
    const prs = JSON.parse(out) as { merged_at: string | null; head?: { sha?: string } }[];
    return prs.some((pr) => pr.merged_at && pr.head?.sha === tip);
  };
}

function deleteBranch(root: string, branch: string): void {
  try {
    git(["branch", "-d", branch], root);
    console.error(`worktree: deleted local branch ${branch}`);
  } catch (e) {
    const err = e as { stderr?: unknown; message?: string };
    console.error(`worktree: kept local branch ${branch} (${String(err.stderr ?? err.message).trim()})`);
  }
  // Not a blanket `fetch --prune`: that strips the tracking ref of every branch the remote
  // deleted, and a squash-merged branch needs its ref for `-d` to accept it. Sweep first.
  const inUse = new Set(listTrees(root).map((t) => t.branch).filter((b): b is string => Boolean(b)));
  const swept = sweepStale({ git: (args) => git(args, root), remote: "origin", inUse, isMerged: mergedPrCheck(root) });
  for (const b of swept.deleted) console.error(`worktree: deleted merged local branch ${b}`);
  for (const k of swept.kept) console.error(`worktree: kept ${k.branch}, its remote is gone (${k.reason})`);
  fetchWithoutPruning({ git: (args) => git(args, root), remote: "origin" });
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  if (cmd === "root") console.log(mainRoot());
  else if (cmd === "name") name(rest[0]);
  else if (cmd === "create") create(rest[0], rest[1]);
  else if (cmd === "dev") await dev(rest[0], rest[1], ...rest.slice(2));
  else if (cmd === "cleanup") await cleanup(rest[0]);
  else die("usage: root | name <issue> | create <branch> [base] | dev start|stop <worktree> | cleanup <branch>", 2);
} catch (e) {
  if (e instanceof Exit) process.exitCode = e.code;
  else {
    const err = e as { stderr?: unknown; message?: string };
    console.error(`worktree: ${String(err.stderr ?? err.message ?? e).trim()}`);
    process.exitCode = 1;
  }
}
