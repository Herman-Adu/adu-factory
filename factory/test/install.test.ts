// bin/install and bin/agent run for real, from a committed copy of this checkout into an empty repo. No network:
// the target has no origin, and `gh` is pointed at a closed port, so the doctor's one call to GitHub is a warn.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const here = path.resolve(import.meta.dirname, "../..");
const FILE = "factory/addenda/approver.addendum.md";
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

describe("project addenda through a real install", () => {
  let tmp = "";
  let template = "";
  let target = "";
  const node = (cwd: string, ...args: string[]) => {
    const p = spawnSync(process.execPath, args, { cwd, encoding: "utf8", env: { ...process.env, HTTPS_PROXY: "http://127.0.0.1:9", GH_TOKEN: "none" } });
    return { code: p.status, out: `${p.stdout}${p.stderr}` };
  };
  const install = () => node(target, path.join(template, "factory/bin/install.ts"), target);
  const at = (rel: string) => path.join(target, rel);
  const lock = () => JSON.parse(fs.readFileSync(at("factory.lock.json"), "utf8")) as { addenda: Record<string, string>; sha: string };

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "install-test-"));
    template = path.join(tmp, "template");
    target = path.join(tmp, "target");
    // The working tree, uncommitted edits included: install refuses a dirty template, so it is committed in the copy.
    for (const f of git(here, "ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0")) {
      if (f === "" || !fs.existsSync(path.join(here, f))) continue;
      fs.mkdirSync(path.dirname(path.join(template, f)), { recursive: true });
      fs.copyFileSync(path.join(here, f), path.join(template, f));
    }
    fs.appendFileSync(path.join(template, ".gitignore"), "\nnode_modules\n");
    git(template, "init", "-q");
    git(template, "add", "-A");
    git(template, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "template");
    fs.mkdirSync(path.join(target, path.dirname(FILE)), { recursive: true });
    git(target, "init", "-q");
    for (const root of [template, target]) fs.cpSync(path.join(here, "node_modules/zod"), path.join(root, "node_modules/zod"), { recursive: true });
  });
  after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  it("hashes the addendum in the lock and leaves its text alone; a re-install says when it pins a changed one", () => {
    fs.writeFileSync(at(FILE), "- The booking calendar.\n");
    assert.match(install().out, /ok {3}addenda: 1 project addendum matches the lock/);
    const first = lock().addenda;
    assert.deepEqual(Object.keys(first), ["approver.addendum.md"]);
    assert.equal(fs.readFileSync(at(FILE), "utf8"), "- The booking calendar.\n");

    fs.writeFileSync(at(FILE), "- The opening hours.\n");
    assert.match(install().out, /approver\.addendum\.md: changed since it was pinned/);
    assert.notDeepEqual(lock().addenda, first);
  });

  it("agent.ts check fails on an unpinned edit in the checkout it is run from, and passes once it is pinned", () => {
    git(target, "add", "-A");
    git(target, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "installed");
    const wt = path.join(tmp, "wt");
    git(target, "worktree", "add", "-q", wt);
    fs.cpSync(path.join(here, "node_modules/zod"), path.join(wt, "node_modules/zod"), { recursive: true });
    fs.writeFileSync(path.join(wt, FILE), "- The price list.\n");
    const check = () => node(wt, "factory/bin/agent.ts", "check");
    assert.match(check().out, /approver\.addendum\.md: changed since it was pinned/);
    assert.equal(check().code, 1);
    assert.equal(node(wt, "factory/bin/agent.ts", "pin").code, 0);
    assert.equal(check().code, 0);
    assert.equal(node(target, "factory/bin/agent.ts", "check").code, 0, "the main checkout is untouched");
  });

  it("refuses an addendum for an agent that does not exist, before it changes anything", () => {
    const stray = at("factory/addenda/aprover.addendum.md");
    fs.writeFileSync(stray, "x");
    const before = fs.readFileSync(at("factory.lock.json"), "utf8");
    const r = install();
    assert.equal(r.code, 1);
    assert.match(r.out, /no agent named "aprover"/);
    assert.equal(fs.readFileSync(at("factory.lock.json"), "utf8"), before);
    fs.rmSync(stray);
  });
});
