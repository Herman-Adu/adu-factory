// The branch in a sandbox: how it gets in, how its commands are run there, and how its commits come back. Git bundles both ways,
// so the sandbox needs no remote, no login and no mount. What comes back was made by unreviewed code: it is one branch, checked by
// git, that only adds to what went in, and taking it runs no hook.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openSandbox, type Sandbox, type SandboxSpec, type SbxHost, type SbxResult } from "./sandbox.ts";
import { worktreeGit as git } from "./worktree-git.ts";

/** Where the branch is in every sandbox. */
export const WORKSPACE = "/home/agent/workspace";
const BUNDLE_IN = "/home/agent/branch.bundle";
/** For one command of the repo's own setup, such as an install with nothing cached. */
const SETUP_LIMIT_SECONDS = 20 * 60;
/** What `timeout` exits with when it had to stop the command. */
const TIMED_OUT = 124;

export interface BranchIn {
  /** The main checkout: where the environment files come from. */
  root: string;
  worktree: string;
  branch: string;
  base: string;
  /** `postSetup` of the main checkout's worktree.config.json. */
  postSetup: string[][];
  /** `sandbox.envFiles` of factory/config.json. */
  envFiles: string[];
}

export interface BroughtIn {
  /** The commit that went in. */
  start: string;
  /** Why the repo's own setup failed, with what it printed, or null. The branch may be the cause. */
  setupProblem: string | null;
}

const text = (r: SbxResult): string => `${r.stdout.toString("utf8")}${r.stderr}`;

/** Hands `use` the path of a temp file, and removes it. */
function withFile<T>(use: (file: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-bundle-"));
  try { return use(path.join(dir, "branch.bundle")); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function inside(box: Sandbox, ...args: string[]): string {
  const r = box.exec(["git", ...args], { cwd: WORKSPACE });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed in the sandbox: ${text(r).trim().slice(-1000)}`);
  return r.stdout.toString("utf8").trim();
}

/** Puts the branch as committed, and the base it is judged against, in the sandbox, and runs the repo's setup there. */
export function bringIn(box: Sandbox, from: BranchIn): BroughtIn {
  const { worktree, branch, base } = from;
  const start = git(worktree, "rev-parse", `refs/heads/${branch}`);
  withFile((file) => {
    git(worktree, "bundle", "create", "-q", file, `refs/heads/${branch}`, `refs/remotes/origin/${base}`);
    box.write(BUNDLE_IN, fs.readFileSync(file));
  });
  inside(box, "init", "-q", "-b", branch, ".");
  inside(box, "fetch", "-q", "--update-head-ok", BUNDLE_IN, `refs/heads/${branch}:refs/heads/${branch}`, `refs/remotes/origin/${base}:refs/remotes/origin/${base}`);
  inside(box, "reset", "-q", "--hard", `refs/heads/${branch}`);
  for (const key of ["user.name", "user.email"]) {
    let value = "";
    try { value = git(worktree, "config", key); } catch { /* not set here either: git then says so when it is asked to commit */ }
    if (value !== "") inside(box, "config", key, value);
  }
  for (const rel of from.envFiles) {
    const file = path.join(from.root, rel);
    if (!fs.existsSync(file)) throw new Error(`"sandbox.envFiles" in factory/config.json names ${rel}, which is not in the main checkout`);
    box.write(`${WORKSPACE}/${rel}`, fs.readFileSync(file));
  }
  return { start, setupProblem: setUp(box, from.postSetup) };
}

/** A sandbox with the branch in it. Throws when there is none to be had, having removed what it made. A removal that fails is printed. */
export function openWithBranch(sbx: SbxHost, spec: SandboxSpec, from: BranchIn): BroughtIn & { box: Sandbox; close: () => void } {
  const box = openSandbox(sbx, spec);
  const close = (): void => {
    const problem = box.close();
    if (problem !== null) console.error(problem);
  };
  try {
    return { ...bringIn(box, from), box, close };
  } catch (e) {
    close();
    throw e;
  }
}

function setUp(box: Sandbox, commands: string[][]): string | null {
  for (const command of commands) {
    const r = limited(box, command, SETUP_LIMIT_SECONDS);
    if (r.timedOut || r.exitCode !== 0) return `\`${command.join(" ")}\` ${r.timedOut ? "took too long" : `ended with exit ${r.exitCode}`}\n${r.output.trim()}`;
  }
  return null;
}

export interface CommandResult { exitCode: number | null; output: string; timedOut: boolean }

/** Stopped inside, by `timeout`: stopping only the `sbx` that waits for it would leave it running beside the next one. */
function limited(box: Sandbox, command: string[], seconds: number): CommandResult {
  const started = Date.now();
  const r = box.exec(["timeout", "-k", "10", String(seconds), ...command], { cwd: WORKSPACE, timeoutMs: (seconds + 60) * 1000 });
  // 125 is sbx's own: it could not run anything, which is no result of the command.
  if (r.status === 125 || (r.status === null && !r.timedOut)) throw new Error(`the sandbox could not run \`${command.join(" ")}\`: ${text(r).trim().slice(-1000)}`);
  return { exitCode: r.status, output: text(r), timedOut: r.timedOut || (r.status === TIMED_OUT && Date.now() - started >= seconds * 1000) };
}

/** Runs one shell line in the branch's folder. Throws when the sandbox could not run it at all. */
export const runCommand = (box: Sandbox, command: string, seconds: number): CommandResult => limited(box, ["sh", "-c", command], seconds);

/** Whether everything in the sandbox's tree is committed, as git in there says. */
export const isClean = (box: Sandbox): boolean => inside(box, "status", "--porcelain") === "";

export type Taken = { ok: true; head: string } | { ok: false; reason: string };

/**
 * Brings the branch's new commits to the worktree. One branch and no other ref, its objects checked, and only a branch that still
 * holds what went in: the worktree moves forward or stays where it was.
 */
export function takeBranch(box: Sandbox, { worktree, branch, start }: { worktree: string; branch: string; start: string }): Taken {
  const landing = `refs/factory/${branch}`;
  try {
    const head = inside(box, "rev-parse", `refs/heads/${branch}`);
    if (head === git(worktree, "rev-parse", "HEAD")) return { ok: true, head };
    const bundle = box.exec(["git", "bundle", "create", "-q", "-", `refs/heads/${branch}`, `^${start}`], { cwd: WORKSPACE });
    if (bundle.status !== 0) return { ok: false, reason: `the branch could not be packed in the sandbox: ${bundle.stderr.trim().slice(-1000)}` };
    withFile((file) => {
      fs.writeFileSync(file, bundle.stdout);
      git(worktree, "-c", "fetch.fsckObjects=true", "-c", "transfer.fsckObjects=true", "fetch", "-q", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", file, `+refs/heads/${branch}:${landing}`);
    });
    const came = git(worktree, "rev-parse", landing);
    try { git(worktree, "merge-base", "--is-ancestor", "HEAD", came); } catch { return { ok: false, reason: "the branch's history was rewritten in the sandbox, so its commits were not taken" }; }
    git(worktree, "merge", "-q", "--ff-only", came);
    return { ok: true, head: came };
  } catch (e) {
    const { stderr, message } = e as { stderr?: unknown; message?: unknown };
    return { ok: false, reason: `the branch could not be taken from the sandbox: ${String(stderr || message || e).trim()}` };
  } finally {
    try { git(worktree, "update-ref", "-d", landing); } catch { /* it never landed */ }
  }
}
