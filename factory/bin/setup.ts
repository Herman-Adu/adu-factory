// bin/setup: set up a repo whose chain and factory files came through its own template, so that it must not run install.
//
//   node factory/bin/setup.ts
//
// Copies no file. Pins the project's addenda (factory/addenda), lists factory/jobs/ in .gitignore, creates the labels the
// repo lacks, and runs the doctor. Works on the checkout this file is in. Safe to repeat: after a sync, run it again.
//
// Exit codes: 0 ok, 1 something could not be set up or the doctor found a FAIL, 2 usage.
import path from "node:path";

import { messageOf } from "../src/attempt.ts";
import { runSetup, sayDoctor } from "../src/setup-run.ts";

const here = path.resolve(import.meta.dirname, "../..");

if (process.argv.length > 2) {
  console.error("usage: setup (no arguments: it sets up the repo it is in)");
  process.exitCode = 2;
} else {
  try {
    const labels = runSetup(here, "setup");
    const code = sayDoctor(here, "setup");
    process.exitCode = labels ? code : 1;
  } catch (e) {
    console.error(`setup: ${messageOf(e)}`);
    process.exitCode = 1;
  }
}
