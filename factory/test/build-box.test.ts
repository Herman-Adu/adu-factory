// The builder's sandbox joined to a real repository and a stand-in `sbx`, and the way its branch then goes to GitHub, with a stand-in `gh`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import { fakeGh } from "../../chain/fake-gh.mjs";
import { tempDir } from "../../chain/test-fixtures.mjs";
import { BOX_JOB_DIR, openBuildBox } from "../src/build-box.ts";
import { SandboxConfigSchema } from "../src/schemas.ts";
import { agentEnv } from "../src/worktree-git.ts";
import { fakeSbx } from "./fake-sbx.ts";
import { npm } from "./package-managers.ts";

const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function setup() {
  const dir = fs.realpathSync.native(tempDir("build-box-"));
  const root = path.join(dir, "repo");
  const worktree = path.join(dir, "wt");
  git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(dir, "clone", "-q", path.join(dir, "origin.git"), root);
  git(root, "checkout", "-q", "-B", "main");
  fs.writeFileSync(path.join(root, "a.txt"), "a\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");
  git(root, "push", "-q", "origin", "main");
  git(root, "worktree", "add", "-q", "-b", "feat/7-x", worktree);
  const sbx = fakeSbx();
  const spec = { root, issue: 7, role: "build" as const, agent: "claude" as const, packageManager: npm, config: SandboxConfigSchema.parse({ template: "t:v1" }) };
  const from = { root, worktree, branch: "feat/7-x", base: "main", postSetup: [], envFiles: [] };
  return { dir, root, worktree, sbx, open: () => openBuildBox(sbx, spec, from) };
}

describe("openBuildBox", { timeout: 60_000 }, () => {
  it("brings the base as it is on GitHub now, for a conflict round to merge: the builder cannot fetch", () => {
    const { dir, worktree, sbx, open } = setup();
    const other = path.join(dir, "other");
    git(dir, "clone", "-q", path.join(dir, "origin.git"), other);
    fs.writeFileSync(path.join(other, "b.txt"), "b\n");
    git(other, "add", "-A");
    git(other, "commit", "-q", "-m", "main moves");
    git(other, "push", "-q", "origin", "main");
    const box = open();
    const inside = path.join(sbx.dirOf(sbx.names()[0] as string), "workspace");
    git(inside, "merge", "-q", "--no-edit", "origin/main");
    assert.ok(box.take().ok);
    assert.ok(fs.existsSync(path.join(worktree, "b.txt")));
  });

  it("runs claude on the branch with the prompt on stdin, and gives nothing for a run that failed or ran out of time", () => {
    const { sbx, open } = setup();
    const box = open();
    const file = box.give("round-1/review-spec.md", "x");
    assert.equal(file, `${BOX_JOB_DIR}/round-1/review-spec.md`);
    let answer: { status: number | null; stdout?: string; timedOut?: boolean } = { status: 0, stdout: "done" };
    const seen: string[] = [];
    sbx.on = (inner, _dir, input) => {
      if (!inner.includes("claude")) return undefined;
      assert.equal(inner[0], "timeout", "the limit holds in the sandbox too: what runs there outlives a killed run here");
      seen.push(`${inner.slice(inner.indexOf("claude") + 1).join(" ")} < ${input}`);
      return answer;
    };
    assert.equal(box.runClaude(["-p"], "the prompt"), "done");
    assert.deepEqual(seen, ["-p < the prompt"]);
    for (const bad of [{ status: 1, stdout: "half" }, { status: null, stdout: "half", timedOut: true }]) {
      answer = bad;
      assert.equal(box.runClaude(["-p"], "x"), null);
    }
  });

  it("does not take a report that is too large to be one, and leaves no sandbox when the branch cannot go in", () => {
    const { root, sbx, open } = setup();
    const box = open();
    box.give("build.md", "x".repeat(1024 * 1024 + 1));
    assert.throws(() => box.read("build.md"), /larger than/);
    assert.equal(box.read("pr-body.md"), null);
    box.close();
    git(root, "remote", "set-url", "origin", path.join(root, "nowhere"));
    assert.throws(open);
    assert.deepEqual(sbx.names(), []);
  });
});

describe("git on this machine, in a worktree with a branch nobody has reviewed", { timeout: 60_000 }, () => {
  it("runs no hook the branch keeps in its tree, whichever part of the factory looks at it", () => {
    const { dir, root, worktree } = setup();
    const ran = path.join(dir, "hooked");
    fs.mkdirSync(path.join(worktree, "hooks"));
    for (const hook of ["post-index-change", "pre-push", "post-merge"]) fs.writeFileSync(path.join(worktree, "hooks", hook), `#!/bin/sh\necho ${hook} >> "${ran.replaceAll("\\", "/")}"\n`, { mode: 0o755 });
    git(worktree, "add", "-A");
    git(worktree, "commit", "-q", "-m", "feat: hooks");
    git(root, "config", "core.hooksPath", "hooks");
    const src = (file: string) => JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../src", file)).href);
    const script = path.join(dir, "look.mjs");
    fs.writeFileSync(script, `import fs from "node:fs";
import { observeBranch } from ${src("build-observe.ts")};
import { branchDiff } from ${src("review-observe.ts")};
import { changedFiles } from ${src("gate.ts")};
import { pushBranch, syncBranch } from ${src("merge-observe.ts")};
const wt = ${JSON.stringify(worktree)};
let later = Date.now();
for (const look of [() => observeBranch(wt, "feat/7-x", 7, "o/r"), () => branchDiff(wt, "main"), () => changedFiles(wt, "main"), () => syncBranch(wt, "main"), () => pushBranch(wt, "feat/7-x", "main")]) {
  later += 5000; // a file git has to look at again: \`git status\` then writes the index, which is what sets the hook off
  fs.utimesSync(wt + "/a.txt", new Date(later), new Date(later));
  look();
}`);
    execFileSync(process.execPath, [...fakeGh(dir, `return "[]";`), script], { stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(fs.existsSync(ran) ? fs.readFileSync(ran, "utf8") : "", "");

    // An agent that starts there runs git itself, beside whatever the machine's own environment sets.
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(worktree, "a.txt"), later, later);
    const env = agentEnv({ ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "x.y", GIT_CONFIG_VALUE_0: "kept" });
    execFileSync("git", ["status"], { cwd: worktree, env, stdio: "ignore" });
    assert.equal(fs.existsSync(ran), false);
    assert.equal(execFileSync("git", ["config", "x.y"], { cwd: worktree, env, encoding: "utf8" }).trim(), "kept");
    execFileSync("git", ["status"], { cwd: worktree, stdio: "ignore" });
    assert.ok(fs.existsSync(ran), "a plain status does set it off, so the checks above mean something");
  });
});

describe("publishBranch", { timeout: 60_000 }, () => {
  it("pushes the branch and opens a draft PR, or brings the open one's text up to date", () => {
    for (const [open, call] of [["[]", "POST"], [JSON.stringify([{ number: 9, draft: true, body: "old", head: { ref: "feat/7-x" } }]), "PATCH"]] as const) {
      const { dir, worktree } = setup();
      const log = path.join(dir, "gh.log");
      const preload = fakeGh(dir, `process.getBuiltinModule("fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n"); return args.includes("-X") ? "{}" : ${JSON.stringify(open)};`);
      const script = path.join(dir, "publish.mjs");
      fs.writeFileSync(script, `import { publishBranch } from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../src/build-observe.ts")).href)};
publishBranch(${JSON.stringify(worktree)}, "feat/7-x", "main", "o/r", { title: "feat: x", body: "Closes #7" });`);
      execFileSync(process.execPath, [...preload, script], { stdio: ["ignore", "pipe", "pipe"] });
      assert.equal(git(dir, "--git-dir=origin.git", "rev-parse", "feat/7-x"), git(worktree, "rev-parse", "HEAD"));
      const write = (fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) as string[][]).filter((a) => a.includes("-X"));
      assert.equal(write.length, 1);
      const said = (write[0] as string[]).join(" ");
      assert.ok(said.includes(call) && said.includes("title=feat: x") && said.includes("body=Closes #7"), said);
      assert.equal(said.includes("draft=true"), call === "POST");
    }
  });
});
