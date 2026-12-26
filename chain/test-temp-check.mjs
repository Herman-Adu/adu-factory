// The test runner's global setup (`npm test` passes it): one run's temp files go in one folder, and a run whose tests
// leave anything there fails. Not the temp directory itself: other programs write to that at the same time.
// Never shipped (it is not in the chain manifest).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isAlive } from "./worktree/proc.mjs";

const PREFIX = "adu-test-";
const remove = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

let root;

export function globalSetup() {
  // A run that was stopped could not remove its own.
  for (const name of fs.readdirSync(os.tmpdir())) {
    const pid = name.startsWith(PREFIX) ? Number(name.slice(PREFIX.length).split("-")[0]) : 0;
    if (!pid || isAlive(pid)) continue;
    try {
      remove(path.join(os.tmpdir(), name));
    } catch (e) {
      console.error(`tests: could not remove ${name}, left by a stopped run: ${e.message}`);
    }
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), `${PREFIX}${process.pid}-`));
  // What os.tmpdir() reads: the first on POSIX, the others on Windows. Every test process inherits them.
  // npm keeps a cache of compiled code in the temp directory, for every run to use: it is no test's.
  process.env.NODE_DISABLE_COMPILE_CACHE = "1";
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = root;
}

export function globalTeardown() {
  const left = fs.readdirSync(root);
  remove(root);
  if (left.length === 0) return;
  console.error(`tests: left in the temp directory: ${left.join(", ")}\ntests: make a folder with tempDir (chain/test-fixtures.mjs), which removes it`);
  process.exitCode = 1;
}
