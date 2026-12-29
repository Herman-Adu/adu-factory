// What git on this machine may run for a branch nobody has reviewed: nothing. Real git, in a real worktree, through every part that looks at one.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import { fakeGh } from "../../chain/fake-gh.mjs";
import { tempDir } from "../../chain/test-fixtures.mjs";
import { agentEnv } from "../src/worktree-git.ts";

const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const src = (file: string) => JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../src", file)).href);

/** A job's worktree whose branch holds `files`, and a base that has moved: one new file, and a.txt changed on both sides when it conflicts. */
function setup(files: Record<string, string | Buffer>, conflict = false) {
  const dir = fs.realpathSync.native(tempDir("worktree-git-"));
  const root = path.join(dir, "repo");
  const worktree = path.join(dir, "wt");
  const commit = (cwd: string, message: string, changed: Record<string, string | Buffer>) => {
    for (const [name, data] of Object.entries(changed)) {
      fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
      fs.writeFileSync(path.join(cwd, name), data, { mode: 0o755 });
    }
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", message);
  };
  git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(dir, "clone", "-q", path.join(dir, "origin.git"), root);
  git(root, "checkout", "-q", "-B", "main");
  git(root, "config", "user.name", "t");
  git(root, "config", "user.email", "t@t");
  commit(root, "init", { "a.txt": "a\n" });
  git(root, "push", "-q", "origin", "main");
  git(root, "worktree", "add", "-q", "-b", "feat/7-x", worktree);
  commit(worktree, "feat: x", { ...files, "a.txt": "branch\n" });
  commit(root, "main moves", { "b.txt": "b\n", ...(conflict ? { "a.txt": "main\n" } : {}) });
  git(root, "push", "-q", "origin", "main");
  return { dir, root, worktree };
}

/** Every look the factory takes at the worktree and every change it makes to it, in a process of its own; what each gave. */
function lookAt(dir: string, worktree: string): unknown[] {
  const script = path.join(dir, "look.mjs");
  fs.writeFileSync(script, `import fs from "node:fs";
import { observeBranch } from ${src("build-observe.ts")};
import { branchDiff } from ${src("review-observe.ts")};
import { changedFiles } from ${src("gate.ts")};
import { pushBranch, syncBranch } from ${src("merge-observe.ts")};
const wt = ${JSON.stringify(worktree)};
let later = Date.now();
const looks = [() => observeBranch(wt, "feat/7-x", 7, "o/r"), () => branchDiff(wt, "main"), () => changedFiles(wt, "main"), () => syncBranch(wt, "main"), () => pushBranch(wt, "feat/7-x", "main")];
console.log(JSON.stringify(looks.map((look) => {
  later += 5000; // a file git has to look at again: \`git status\` then writes the index, which is what sets a hook off
  fs.utimesSync(wt + "/a.txt", new Date(later), new Date(later));
  return look() ?? null;
})));`);
  const env = { ...process.env };
  delete env["NoDefaultCurrentDirectoryInExePath"]; // some terminals set it already, and then nothing here is shown
  return JSON.parse(execFileSync(process.execPath, [...fakeGh(dir, `return "[]";`), script], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] })) as unknown[];
}

describe("git on this machine, in a worktree with a branch nobody has reviewed", { timeout: 60_000 }, () => {
  const noting = (dir: string) => `#!/bin/sh\necho "$0 $1" >> "${path.join(dir, "ran").replaceAll("\\", "/")}"\n`;
  const ranIn = (dir: string): string => { const f = path.join(dir, "ran"); return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : ""; };

  it("runs no hook the branch keeps in its tree, and neither does the git of an agent that starts there", () => {
    const { dir, root, worktree } = setup({});
    for (const hook of ["post-index-change", "pre-push", "post-merge"]) {
      fs.mkdirSync(path.join(worktree, "hooks"), { recursive: true });
      fs.writeFileSync(path.join(worktree, "hooks", hook), noting(dir), { mode: 0o755 });
    }
    git(worktree, "add", "-A");
    git(worktree, "commit", "-q", "-m", "feat: hooks");
    git(root, "config", "core.hooksPath", "hooks");
    lookAt(dir, worktree);
    assert.equal(ranIn(dir), "");

    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(worktree, "a.txt"), later, later);
    const env = agentEnv(worktree, { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "x.y", GIT_CONFIG_VALUE_0: "kept" });
    execFileSync("git", ["status"], { cwd: worktree, env: { ...env, GIT_OPTIONAL_LOCKS: "1" }, stdio: "ignore" });
    assert.equal(ranIn(dir), "");
    assert.equal(execFileSync("git", ["config", "x.y"], { cwd: worktree, env, encoding: "utf8" }).trim(), "kept");
    execFileSync("git", ["status"], { cwd: worktree, stdio: "ignore" });
    assert.notEqual(ranIn(dir), "", "a plain status does set one off, so the checks above mean something");
  });

  it("runs no filter, diff or merge program the repo's config names, which the branch chooses in .gitattributes and may keep in its tree", () => {
    for (const conflict of [false, true]) {
      const { dir, root, worktree } = setup({ ".gitattributes": "*.txt filter=own diff=own merge=own\n" }, conflict);
      fs.writeFileSync(path.join(worktree, "tool.sh"), `${noting(dir)}cat\n`, { mode: 0o755 });
      git(worktree, "add", "-A");
      git(worktree, "commit", "-q", "-m", "feat: tool");
      for (const [key, value] of [["filter.own.clean", "sh ./tool.sh clean"], ["filter.own.smudge", "sh ./tool.sh smudge"], ["filter.own.required", "true"],
        ["diff.own.textconv", "sh ./tool.sh textconv"], ["diff.own.command", "sh ./tool.sh diff"], ["diff.external", "sh ./tool.sh external"], ["merge.own.driver", "sh ./tool.sh merge"]] as const) git(root, "config", key, value);
      const [, diff, , synced] = lookAt(dir, worktree) as [unknown, { patch: string }, unknown, { ok: boolean }];
      assert.equal(ranIn(dir), "");
      assert.match(diff.patch, /^\+branch$/m);
      // git's own merge takes the driver's place: what it cannot merge is a conflict, for a person.
      assert.equal(synced.ok, !conflict);
      assert.equal(git(worktree, "diff", "--name-only", "--no-ext-diff", "--diff-filter=U"), "");
      fs.rmSync(path.join(dir, "ran"), { force: true });
      git(worktree, "diff", "HEAD~1");
      assert.notEqual(ranIn(dir), "", "plain git does run them, so the checks above mean something");
    }
  });

  it("merges a file that both sides changed as git itself does when its merge driver is not run", () => {
    const lines = (first: string, last: string) => [first, ..."2345678", last, ""].join("\n");
    const { dir, root, worktree } = setup({ ".gitattributes": "*.txt merge=own\n" });
    git(worktree, "merge", "-q", "--no-edit", "origin/main");
    fs.writeFileSync(path.join(root, "b.txt"), lines("1", "9"));
    git(root, "commit", "-q", "-am", "chore: long file");
    git(worktree, "merge", "-q", "--no-edit", "main");
    fs.writeFileSync(path.join(root, "b.txt"), lines("main", "9"));
    git(root, "commit", "-q", "-am", "chore: first line");
    git(root, "push", "-q", "origin", "main");
    fs.writeFileSync(path.join(worktree, "b.txt"), lines("1", "branch"));
    git(worktree, "commit", "-q", "-am", "feat: last line");
    git(root, "config", "merge.own.driver", `sh -c "echo ran > '${path.join(dir, "ran").replaceAll("\\", "/")}'"`);
    const [, , , synced] = lookAt(dir, worktree) as [unknown, unknown, unknown, { ok: boolean; reason?: string }];
    assert.ok(synced.ok, synced.reason);
    assert.equal(ranIn(dir), "");
    assert.equal(fs.readFileSync(path.join(worktree, "b.txt"), "utf8").replaceAll("\r", ""), lines("main", "branch"));
  });

  it("says a binary file that both sides changed is a conflict, when its merge driver is not run", () => {
    const { dir, root, worktree } = setup({ ".gitattributes": "*.txt merge=own\n", "a.txt": Buffer.from([0, 1]) });
    git(worktree, "rm", "-q", "a.txt");
    fs.writeFileSync(path.join(worktree, "a.txt"), Buffer.from([0, 1, 2]));
    git(worktree, "add", "-A");
    git(worktree, "commit", "-q", "-m", "feat: binary");
    fs.writeFileSync(path.join(root, "a.txt"), Buffer.from([0, 3]));
    git(root, "commit", "-q", "-am", "chore: binary");
    git(root, "push", "-q", "origin", "main");
    git(root, "config", "merge.own.driver", "exit 0");
    const [, , , synced] = lookAt(dir, worktree) as [unknown, unknown, unknown, { ok: boolean; reason?: string }];
    assert.equal(synced.ok, false);
    assert.match(synced.reason ?? "", /CONFLICT.*a\.txt/);
  });

  it("runs no program of the branch that is named like one of ours: Windows looks in the current folder first", { skip: process.platform !== "win32" && "Windows only" }, () => {
    const other = fs.readFileSync(path.join(process.env["SystemRoot"] ?? "C:/Windows", "System32/whoami.exe"));
    const { dir, worktree } = setup({ "git.exe": other, "gh.exe": other, "claude.exe": other });
    const [seen, , files] = lookAt(dir, worktree) as [{ treeClean: boolean }, unknown, string[]];
    assert.equal(seen.treeClean, true);
    assert.ok(files.includes("git.exe"));
    const script = path.join(dir, "claude.mjs");
    fs.writeFileSync(script, `import { spawnSync } from "node:child_process";
import { agentEnv } from ${src("worktree-git.ts")};
const p = spawnSync("claude", ["--version"], { cwd: ${JSON.stringify(worktree)}, env: agentEnv(${JSON.stringify(worktree)}), encoding: "utf8" });
console.log(p.error?.code ?? p.stdout);`);
    const env = { ...process.env };
    delete env["NoDefaultCurrentDirectoryInExePath"];
    // whoami refuses the flag and prints nothing on stdout; the real one prints its version, and a machine without it has none to find.
    assert.match(execFileSync(process.execPath, [script], { encoding: "utf8", env }), /Claude Code|ENOENT/);
  });
});
