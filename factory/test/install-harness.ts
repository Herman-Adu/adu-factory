// A committed copy of this checkout as the template, for the tests that run bin/install for real. No network: `gh` and
// git's https are pointed at a closed port, and a `claude` new enough for install stands in for this machine's.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { tempDir } from "../../chain/test-fixtures.mjs";

const here = path.resolve(import.meta.dirname, "../..");
/** The variable as this process spells it: `Path` on Windows, and a second spelling would be ignored. */
const PATH = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
// No git config but this: a machine's hooks, signing or excludes must not reach the test's repos, nor the install's own git.
const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", // git maps it on Windows too; os.devNull it cannot open
  // The default excludes file (~/.config/git/ignore) is read even with no config at all, unless one is named.
  GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.excludesFile", GIT_CONFIG_VALUE_0: "/dev/null",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
};
export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV }, stdio: ["ignore", "pipe", "pipe"] });

/** Has git read a repo on GitHub from a local one instead. */
export const insteadOf = (url: string, local: string) => ({
  GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_1: `url.${local.replaceAll("\\", "/")}.insteadOf`, GIT_CONFIG_VALUE_1: url,
});

export interface Installer {
  tmp: string;
  template: string;
  /** Runs Node in `cwd`; `code` is its exit code, `out` all it printed. */
  node: (cwd: string, args: string[], env?: Record<string, string>) => { code: number | null; out: string };
  install: (target: string, args?: string[], env?: Record<string, string>) => { code: number | null; out: string };
  /** An empty git repo beside the template, with these files in it, not committed. */
  repo: (name: string, files?: Record<string, string>) => string;
  cleanup: () => void;
}

export function installer(): Installer {
  const tmp = tempDir("install-test-");
  const template = path.join(tmp, "template");
  // The working tree, uncommitted edits included: install refuses a dirty template, so it is committed in the copy.
  for (const f of git(here, "ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0")) {
    if (f === "" || !fs.existsSync(path.join(here, f))) continue;
    fs.mkdirSync(path.dirname(path.join(template, f)), { recursive: true });
    fs.copyFileSync(path.join(here, f), path.join(template, f));
  }
  git(template, "init", "-q");
  git(template, "add", "-A");
  git(template, "commit", "-qm", "template");
  // Node looks up the tree for a package, so one copy beside the repos serves them all and is in none of them.
  fs.cpSync(path.join(here, "node_modules/zod"), path.join(tmp, "node_modules/zod"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "bin"));
  fs.writeFileSync(path.join(tmp, "bin/claude.cmd"), "@echo 2.1.400 (Claude Code)\r\n");
  fs.writeFileSync(path.join(tmp, "bin/claude"), "#!/bin/sh\necho '2.1.400 (Claude Code)'\n", { mode: 0o755 });

  const node: Installer["node"] = (cwd, args, env = {}) => {
    const p = spawnSync(process.execPath, args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV, [PATH]: `${path.join(tmp, "bin")}${path.delimiter}${process.env[PATH]}`, HTTPS_PROXY: "http://127.0.0.1:9", GH_TOKEN: "none", ...env } });
    return { code: p.status, out: `${p.stdout}${p.stderr}` };
  };
  return {
    tmp, template, node,
    install: (target, args = [], env = {}) => node(target, [path.join(template, "factory/bin/install.ts"), target, ...args], env),
    repo: (name, files = {}) => {
      const dir = path.join(tmp, name);
      fs.mkdirSync(dir);
      git(dir, "init", "-q");
      for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), text);
      }
      return dir;
    },
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}
