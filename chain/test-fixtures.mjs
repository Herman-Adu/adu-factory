// What the tests of the chain and of the factory share: folders that are removed after them, ports,
// and a way for the processes they start not to outlive them.
// Never shipped (it is not in the chain manifest).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

import { isPortFree } from "./worktree/proc.mjs";

/**
 * A line for the source of any process a test starts, CommonJS or a module: it exits soon after the test process is
 * gone. A stopped run skips its cleanup, and a detached server would keep its port. It watches the test process by its
 * pid and not its own parent, since a test may end the launcher and count on the server to live on.
 */
export const EXIT_WITH_TEST = ` setInterval(() => { try { process.kill(${process.pid}, 0); } catch { process.exit(); } }, 500).unref();`;

const made = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A new folder in the temp directory, removed once the tests of the calling file have run. */
export function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

const given = new Set();

/**
 * `n` ports that nobody holds, and none that this process was given before. They lie below the ones a system hands out by
 * itself (from 32768 on Linux, from 49152 on Windows and macOS): one of those, or the one the engine moves a server to
 * from there, can go to a test that runs beside this one before the server has bound it.
 */
export async function freePorts(n) {
  const ports = [];
  while (ports.length < n) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    if (given.has(port)) continue;
    given.add(port); // before the wait below, in which another call may draw it
    if (await isPortFree(port)) ports.push(port);
  }
  return ports;
}
