// What the tests of the chain and of the factory share: folders that are removed after them, and a way
// for the processes they start not to outlive them.
// Never shipped (it is not in the chain manifest).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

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
