// The dev servers of a worktree: which ports they get, and the record of what was started.
// worktree.mjs starts and stops them.

import fs from "node:fs";
import path from "node:path";

import { PORT_PLACEHOLDER } from "./config.mjs";
import { isAlive, isPortFree, probe as probePort } from "./proc.mjs";

/** The record of what was started, a file in the worktree. */
export const RECORD_FILE = ".dev-server.json";
/** What the servers of a worktree print. */
export const LOG_FILE = ".dev-server.log";
/** In each line of a `dev stop` that leaves a port held: it can end well then, and the factory looks for this. */
export const STILL_HELD = "still held";
/** Between one worktree's port for a service and the next one's. */
const PORT_STEP = 10;
const PORT_TRIES = 100;

/**
 * The repo's servers in one shape, from `devServer` or `devServers`; null when it has none. The one of a
 * `devServer` has a null name.
 */
export function serversOf({ devServer, devServers }) {
  if (devServers) return devServers;
  if (!devServer) return null;
  const { command, ...service } = devServer;
  return { command, services: [{ name: null, ...service }] };
}

/** `3000`, or `3000 (web)` for a service with a name. */
export const portLabel = ({ name, port }) => (name ? `${port} (${name})` : `${port}`);

/** Whether the command says where this service's port goes, so that it can be another one. */
export const takesPort = (command, service) => fillPorts(command, [{ ...service, port: "" }]).join(" ") !== command.join(" ");

/** `command` with each placeholder replaced by its service's port. */
export function fillPorts(command, services) {
  const portFor = (placeholder, name) => (name === undefined ? services[0] : services.find((s) => s.name === name))?.port ?? placeholder;
  return command.map((word) => word.replace(PORT_PLACEHOLDER, (placeholder, name) => String(portFor(placeholder, name))));
}

/**
 * The ports to start on. Fixed ones stay as configured. The others move together, PORT_STEP at a time, to the first
 * set that is free and in no other worktree's record: its server may not have bound its port yet.
 * @param {number[]} claimed
 * @param {{ exact?: boolean }} [options]  `exact`: these ports or none, whatever the command takes
 * @returns {Promise<{ services: object[], taken: object | null }>} `taken` is the service whose port cannot be had
 */
export async function pickPorts({ command, services }, claimed, { exact = false } = {}) {
  const free = async (port) => !claimed.includes(port) && (await isPortFree(port));
  const movable = exact ? [] : services.filter((s) => takesPort(command, s));
  const fixed = services.filter((s) => !movable.includes(s));
  for (const s of fixed) if (!(await free(s.port))) return { services, taken: s };
  let taken = null;
  for (let i = 0; i < PORT_TRIES; i += 1) {
    const at = (s) => (movable.includes(s) ? { ...s, port: s.port + i * PORT_STEP } : s);
    taken = null;
    for (const s of movable.map(at)) {
      if (s.port > 65535 || fixed.some((f) => f.port === s.port) || !(await free(s.port))) taken ??= s;
    }
    if (!taken) return { services: services.map(at), taken };
  }
  return { services, taken };
}

/**
 * What was started for the worktree `dir`: `{ name, port, pid, startedAt, listener }` for each service, or [] when nothing is
 * on record. `pid` is the command that was run; `listener` is the process that then held the port, `{ pid, startedAt }`,
 * which can outlive the command and need not name the worktree.
 */
export function readServers(dir) {
  try {
    return serversIn(fs.readFileSync(path.join(dir, RECORD_FILE), "utf8"));
  } catch {
    return []; // none, or unreadable: treat as not running
  }
}

/** The servers in the text of a record. Throws when it is not one. */
export function serversIn(text) {
  const record = JSON.parse(text);
  return record.servers ?? [{ name: null, ...record }]; // a record from when there was one server
}

/** Replace the record; none started, or left, means no file. */
export function writeServers(dir, servers) {
  if (servers.length === 0) fs.rmSync(path.join(dir, RECORD_FILE), { force: true });
  else fs.writeFileSync(path.join(dir, RECORD_FILE), JSON.stringify({ servers }));
}

/** The ports that live servers of these worktrees were started on. */
export const claimedPorts = (dirs) => dirs.flatMap(readServers).filter((s) => isAlive(s.pid)).map((s) => s.port);

/** Wait until every service answers as expected; returns the ones that never did. */
export async function waitHealthy(services, { probe = probePort, tries = 60, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let down = services;
  for (let i = 0; i < tries && down.length > 0; i += 1) {
    if (i > 0) await sleep(1000);
    const up = await Promise.all(down.map((s) => probe(s.port, s.health, s.expect)));
    down = down.filter((_, at) => !up[at]);
  }
  return down;
}
