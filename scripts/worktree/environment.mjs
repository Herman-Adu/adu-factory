// The repo's own app environment (a container stack, usually) for one worktree. The engine runs the
// repo's start, stop and status commands in the worktree and reads what status prints. It never touches
// a container, and the repo allocates the ports.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { git } from "./git.mjs";
import { killTree } from "./proc.mjs";

const MINUTE = 60_000;
/** How long each command may run, and how long services may stay `starting` after a start. Killing a stop
 * half-way leaves containers behind, so it gets far longer than it should need. */
export const LIMITS = { start: 20 * MINUTE, stop: 10 * MINUTE, status: MINUTE, starting: 5 * MINUTE };
const POLL_MS = 2000;
/** What a killed command, or a pipe one of its children still holds, gets to close. */
const GRACE_MS = 3000;

/** The words Docker has for a container's health; `none` is running with no health check. */
const HEALTH = ["healthy", "starting", "unhealthy", "none"];

// ---- The record: the engine started this worktree's environment ---------------------------

// In the worktree's own git dir, like the gates' record: it cannot dirty the tree, and goes with it.
const recordPath = (dir) => path.resolve(dir, git(dir, ["rev-parse", "--git-path", "chain-environment.json"]));

/** Whether the engine started the worktree's environment and has not stopped it since. */
export const wasStarted = (dir) => fs.existsSync(recordPath(dir));

/** The stop command of the environment as it was started, for when the config has none any more. */
function recordedStop(dir) {
  try {
    return JSON.parse(fs.readFileSync(recordPath(dir), "utf8")).stop;
  } catch {
    return undefined;
  }
}

// ---- Running a command --------------------------------------------------------------------

/**
 * Run one of the repo's commands to its end, or to `limit` ms, when it and all it started are killed.
 * Its output goes to stderr as it comes, but with "capture" its stdout is returned instead. "inherit" is for a command that may
 * leave a process running in the background: that one keeps its output, which a pipe to this process would break.
 * @param {{ cwd: string, limit: number, output?: "show" | "capture" | "inherit" }} options
 * @returns {Promise<{ ok: boolean, stdout: string, problem: string }>} `problem` is one line: the command, how it failed and the last it said
 */
export function runCommand(command, { cwd, limit, output = "show" }) {
  const shell = process.platform === "win32"; // it finds pnpm.cmd and the like
  const [cmd, args] = shell ? [command.join(" "), []] : [command[0], command.slice(1)];
  return new Promise((resolve) => {
    // Its own process group on POSIX, so that the whole of it can be killed.
    const child = spawn(cmd, args, { cwd, shell, detached: !shell, windowsHide: true, stdio: output === "inherit" ? ["ignore", 2, 2] : ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let last = "";
    let timedOut = false;
    let grace;
    const lastLine = (text) => {
      last = (last + text).slice(-4000);
    };
    child.stdout?.setEncoding("utf8").on("data", (d) => {
      if (output === "capture") stdout += d;
      else {
        process.stderr.write(d);
        lastLine(d);
      }
    });
    child.stderr?.setEncoding("utf8").on("data", (d) => {
      process.stderr.write(d);
      lastLine(d);
    });
    const finish = (how) => {
      clearTimeout(timer);
      clearTimeout(grace);
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      const said = last.trim().split(/\r?\n/).at(-1).trim();
      resolve({ ok: how === null, stdout, problem: how === null ? "" : `\`${command.join(" ")}\` ${how}${said ? `: ${said}` : ""}` });
    };
    const outcome = (code, signal) => (timedOut ? `did not end within ${limit / MINUTE} minutes and was killed` : code === 0 ? null : `failed (${code === null ? signal : `exit ${code}`})`);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
      grace = setTimeout(() => {
        try {
          if (!shell) process.kill(-child.pid, "SIGKILL");
        } catch {
          /* it ended meanwhile */
        }
        finish(outcome());
      }, GRACE_MS);
    }, limit);
    child.once("error", (e) => finish(`could not run (${e.message})`));
    child.once("close", (code, signal) => finish(outcome(code, signal)));
    // A process left running in the background can hold the pipes, and `close` waits for them.
    child.once("exit", (code, signal) => {
      if (!timedOut) grace = setTimeout(() => finish(outcome(code, signal)), GRACE_MS);
    });
  });
}

// ---- Status -------------------------------------------------------------------------------

/**
 * What a status command printed: `{ "up": boolean, "services": [{ "name", "url", "health" }] }`. `url` may be null or
 * absent for a service with no address. Throws an Error that shows the output when it is anything else.
 */
export function parseStatus(stdout) {
  const text = stdout.trim();
  const refuse = (why) => {
    throw new Error(text === "" ? `${why}; it printed nothing` : `${why}; it printed: ${text.slice(0, 2000)}`);
  };
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    refuse("the output is not valid JSON");
  }
  if (typeof value?.up !== "boolean") refuse('"up" must be true or false');
  if (!Array.isArray(value.services)) refuse('"services" must be an array');
  const services = value.services.map((s) => {
    const { name, url = null, health } = s ?? {};
    if (typeof name !== "string" || name === "") refuse("every service needs a name");
    if (url !== null && !(typeof url === "string" && URL.canParse(url) && url.includes("://"))) refuse(`service "${name}" needs a full url, or null when it has none`);
    if (!HEALTH.includes(health)) refuse(`service "${name}" needs a health of ${HEALTH.join(", ")}`);
    return { name, url, health };
  });
  return { up: value.up, services };
}

/** The environment of the worktree `dir`, from the repo's status command. Its JSON counts, not its exit code: one may fail for an unhealthy service. */
export async function readStatus(environment, dir) {
  const res = await runCommand(environment.status, { cwd: dir, limit: LIMITS.status, output: "capture" });
  try {
    return parseStatus(res.stdout);
  } catch (e) {
    throw new Error(res.ok ? `\`${environment.status.join(" ")}\`: ${e.message}` : `${res.problem}; ${e.message}`);
  }
}

// ---- Start and stop -----------------------------------------------------------------------

/** Start it, and wait while a service is `starting`. Returns its status; throws when a command fails. */
export async function startEnvironment(environment, dir) {
  // On record before it runs: one that fails half-way can leave containers, and those are ours to stop.
  fs.writeFileSync(recordPath(dir), `${JSON.stringify({ stop: environment.stop, startedAt: new Date().toISOString() })}\n`);
  const res = await runCommand(environment.start, { cwd: dir, limit: LIMITS.start, output: "inherit" });
  if (!res.ok) throw new Error(`environment.start ${res.problem}`);
  const deadline = Date.now() + LIMITS.starting;
  for (;;) {
    const status = await readStatus(environment, dir);
    if (!status.services.some((s) => s.health === "starting") || Date.now() + POLL_MS > deadline) return status;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/** Stop it with the config's command, else the one on record. Returns null when it stopped or there is none, else why it did not. */
export async function stopEnvironment(environment, dir) {
  const stop = environment?.stop ?? recordedStop(dir);
  if (!stop) return wasStarted(dir) ? "the engine started it, but neither worktree.config.json nor the record says how to stop it" : null;
  const res = await runCommand(stop, { cwd: dir, limit: LIMITS.stop });
  if (!res.ok) return res.problem;
  fs.rmSync(recordPath(dir), { force: true });
  return null;
}

/** An address by scheme, host and port: what only one service can have. */
const addressOf = (url) => {
  const { protocol, host } = new URL(url);
  return `${protocol}//${host}`;
};

/**
 * The services that another worktree's environment has at the same address, so that a request may reach that one.
 * @param {{ url: string | null, name: string }[]} services
 * @param {{ dir: string, services: object[] }[]} others  what is up elsewhere
 */
export const clashes = (services, others) =>
  services.filter((s) => s.url !== null).flatMap((s) => others.filter((o) => o.services.some((t) => t.url !== null && addressOf(t.url) === addressOf(s.url))).map((o) => ({ name: s.name, url: s.url, dir: o.dir })));
