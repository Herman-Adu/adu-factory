// The real probe behind `bin/doctor.ts` and the end of `bin/install.ts` and `bin/setup.ts`: reads files, `git`, `gh` and `sbx`.
// Read-only. The checks themselves are in doctor.ts and never touch any of this.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { lstatOrNull } from "./agents.ts";
import { repoOfRemote } from "./chain-manifest.mjs";
import { runDoctor, type Finding, type Probe } from "./doctor.ts";
import { readiness, realSbx } from "./sandbox.ts";
import { loadConfig } from "./store.ts";

function run(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 });
}

/** `gh api GET`: a list comes back as one flat array (all pages), anything else as the parsed body. */
export function ghGet(cwd: string, route: string): unknown {
  const out = run("gh", ["api", "--paginate", "--slurp", route], cwd).trim();
  if (out === "") return null;
  const pages = JSON.parse(out) as unknown[];
  // --slurp wraps every response in a list of pages. A single object page is the body itself.
  return pages.length === 1 && !Array.isArray(pages[0]) ? pages[0] : pages.flat();
}

export function realProbe(target: string): Probe {
  let repo: string | null = null;
  try {
    repo = repoOfRemote(run("git", ["remote", "get-url", "origin"], target));
  } catch {
    repo = null;
  }
  return {
    repo,
    read: (rel) => {
      try {
        return fs.readFileSync(path.join(target, rel), "utf8");
      } catch {
        return null;
      }
    },
    // Only "absent" is an empty list: any other failure throws, so an unreadable directory is never "no files".
    list: (rel) => (lstatOrNull(path.join(target, rel)) === null ? [] : fs.readdirSync(path.join(target, rel)).sort()),
    sandbox: (template) => readiness(realSbx(), "claude", template),
    gh: (route) => ghGet(target, route),
    ignored: (rel) => {
      try {
        run("git", ["check-ignore", "-q", rel], target);
        return true;
      } catch {
        return false;
      }
    },
  };
}

export function diagnose(target: string, probe: Probe = realProbe(target)): Finding[] {
  return runDoctor(probe, loadConfig(target));
}
