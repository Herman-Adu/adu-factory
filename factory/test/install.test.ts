// bin/install, bin/agent and bin/gate run for real, from a committed copy of this checkout into an empty repo. No network:
// the target has no origin, and `gh` is pointed at a closed port, so the doctor's one call to GitHub is a warn.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const here = path.resolve(import.meta.dirname, "../..");
/** The variable as this process spells it: `Path` on Windows, and a second spelling would be ignored. */
const PATH = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
const FILE = "factory/addenda/approver.addendum.md";
// No git config but this: a machine's hooks, signing or excludes must not reach the test's repos, nor the install's own git.
const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", // git maps it on Windows too; os.devNull it cannot open
  // The default excludes file (~/.config/git/ignore) is read even with no config at all, unless one is named.
  GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.excludesFile", GIT_CONFIG_VALUE_0: "/dev/null",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV }, stdio: ["ignore", "pipe", "pipe"] });

describe("an installed repo", () => {
  let tmp = "";
  let template = "";
  let target = "";
  let first = "";
  const node = (cwd: string, ...args: string[]) => {
    const p = spawnSync(process.execPath, args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV, [PATH]: `${path.join(tmp, "bin")}${path.delimiter}${process.env[PATH]}`, HTTPS_PROXY: "http://127.0.0.1:9", GH_TOKEN: "none" } });
    return { code: p.status, out: `${p.stdout}${p.stderr}` };
  };
  const install = () => node(target, path.join(template, "factory/bin/install.ts"), target);
  const at = (rel: string) => path.join(target, rel);
  const lock = () => JSON.parse(fs.readFileSync(at("factory.lock.json"), "utf8")) as { addenda: Record<string, string>; starters?: Record<string, { text: string | null }>; sha: string };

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
    git(template, "init", "-q");
    git(template, "add", "-A");
    git(template, "commit", "-qm", "template");
    fs.mkdirSync(path.join(target, path.dirname(FILE)), { recursive: true });
    git(target, "init", "-q");
    // Node looks up the tree for a package, so one copy beside the repos serves them all and is in none of them.
    fs.cpSync(path.join(here, "node_modules/zod"), path.join(tmp, "node_modules/zod"), { recursive: true });
    // A `claude` new enough for install, whatever this machine has.
    fs.mkdirSync(path.join(tmp, "bin"));
    fs.writeFileSync(path.join(tmp, "bin/claude.cmd"), "@echo 2.1.400 (Claude Code)\r\n");
    fs.writeFileSync(path.join(tmp, "bin/claude"), "#!/bin/sh\necho '2.1.400 (Claude Code)'\n", { mode: 0o755 });
    fs.writeFileSync(at(FILE), "- The booking calendar.\n");
    first = install().out;
  });
  after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  it("hashes the addendum in the lock and leaves its text alone; a re-install says when it pins a changed one", () => {
    assert.match(first, /claude 2\.1\.400/);
    assert.match(first, /ok {3}addenda: 1 project addendum matches the lock/);
    const pinned = lock().addenda;
    assert.deepEqual(Object.keys(pinned), ["approver.addendum.md"]);
    assert.equal(fs.readFileSync(at(FILE), "utf8"), "- The booking calendar.\n");

    fs.writeFileSync(at(FILE), "- The opening hours.\n");
    assert.match(install().out, /approver\.addendum\.md: changed since it was pinned/);
    assert.notDeepEqual(lock().addenda, pinned);
  });

  it("a pnpm repo gets pnpm's commands, and one that does not tell its package manager is refused before anything is written", () => {
    const repo = path.join(tmp, "pnpm-target");
    fs.mkdirSync(repo);
    git(repo, "init", "-q");
    for (const f of ["pnpm-lock.yaml", "yarn.lock"]) fs.writeFileSync(path.join(repo, f), "");
    const installHere = () => node(repo, path.join(template, "factory/bin/install.ts"), repo);
    const r = installHere();
    assert.equal(r.code, 1);
    assert.match(r.out, /pnpm-lock\.yaml and yarn\.lock.*nothing was changed/);
    assert.deepEqual(fs.readdirSync(repo).sort(), [".git", "pnpm-lock.yaml", "yarn.lock"]);

    fs.rmSync(path.join(repo, "yarn.lock"));
    const { out } = installHere();
    const json = (rel: string) => JSON.parse(fs.readFileSync(path.join(repo, rel), "utf8"));
    assert.deepEqual(json("worktree.config.json").postSetup, [["pnpm", "install", "--frozen-lockfile", "--prefer-offline"]]);
    assert.deepEqual(json("factory/checks.json").checks.map((c: { command: string }) => c.command), ["pnpm run typecheck", "pnpm run test"]);
    assert.match(out, /runs `pnpm install --frozen-lockfile` then `pnpm run verify`/);
    assert.match(out, /ok {3}package-manager: the repo uses pnpm/);
    for (const rel of ["worktree.config.json", "factory/checks.json"]) assert.match(installHere().out, new RegExp(`kept ${rel}`));
  });

  it("an npm repo gets the template's own files", () => {
    assert.equal(fs.readFileSync(at("factory/checks.json"), "utf8"), fs.readFileSync(path.join(template, "factory/checks.json"), "utf8"));
    assert.match(first, /runs `npm ci` then `npm run verify`/);
  });

  it("a re-install upgrades the station docs nobody edited and names each edited one that is behind", () => {
    const RUNGS = "docs/agents/rungs.md";
    const LABELS = "docs/agents/triage-labels.md";
    const old = { rungs: fs.readFileSync(at(RUNGS), "utf8"), labels: fs.readFileSync(at(LABELS), "utf8") };
    const oldSha = lock().sha;
    fs.appendFileSync(at(LABELS), "Our own label.\n");
    for (const f of ["rungs.md", "triage-labels.md"]) fs.appendFileSync(path.join(template, "chain/docs-agents", f), "A new rule.\n");
    git(template, "commit", "-qam", "new rules");

    const { out } = install();
    assert.match(out, /updated docs\/agents\/rungs\.md/);
    assert.match(fs.readFileSync(at(RUNGS), "utf8"), /A new rule\.\n$/);
    assert.match(out, /docs\/agents\/triage-labels\.md may be stale/);
    assert.ok(out.includes(`diff ${oldSha} ${lock().sha} -- chain/docs-agents/triage-labels.md`), "it says how to see what changed");
    assert.equal(fs.readFileSync(at(LABELS), "utf8"), `${old.labels}Our own label.\n`);

    // Overlooked once, it is named again, still from the version it was last in line with.
    assert.ok(install().out.includes(`diff ${oldSha} ${lock().sha} -- chain/docs-agents/triage-labels.md`));
    fs.appendFileSync(at(LABELS), "Another.\n");
    assert.match(install().out, /kept docs\/agents\/triage-labels\.md \(the project's own, edited since it was named as possibly stale\)/);
    fs.writeFileSync(at(LABELS), `${old.labels}Our own label.\n`);

    // A lock from before starters were hashed: the template's own history tells the old text from an edit.
    const { starters, ...before } = lock();
    assert.ok(starters?.[RUNGS]);
    fs.writeFileSync(at("factory.lock.json"), JSON.stringify(before));
    fs.writeFileSync(at(RUNGS), old.rungs);
    const again = install().out;
    assert.match(again, /updated docs\/agents\/rungs\.md/);
    assert.match(again, /docs\/agents\/triage-labels\.md may be stale.*git diff --no-index/);
    assert.equal(fs.readFileSync(at(LABELS), "utf8"), `${old.labels}Our own label.\n`);
    assert.deepEqual(lock().starters?.[RUNGS], { text: starters[RUNGS].text });
    fs.writeFileSync(at(LABELS), old.labels);
  });

  it("agent.ts check fails on an unpinned edit in the checkout it is run from, and passes once it is pinned", () => {
    git(target, "add", "-A");
    git(target, "commit", "-qm", "installed");
    const wt = path.join(tmp, "wt");
    git(target, "worktree", "add", "-q", wt);
    fs.writeFileSync(path.join(wt, FILE), "- The price list.\n");
    const check = () => node(wt, "factory/bin/agent.ts", "check");
    assert.match(check().out, /approver\.addendum\.md: changed since it was pinned/);
    assert.equal(check().code, 1);
    assert.equal(node(wt, "factory/bin/agent.ts", "pin").code, 0);
    assert.equal(check().code, 0);
    assert.equal(node(target, "factory/bin/agent.ts", "check").code, 0, "the main checkout is untouched");
  });

  it("bin/gate refuses while another gate of the same job runs, and leaves that one's lock alone", () => {
    assert.equal(node(target, "factory/bin/job.ts", "init", "7", "docs").code, 0);
    const held = at("factory/jobs/issue-7/gate.lock");
    fs.writeFileSync(held, JSON.stringify({ pid: process.pid }));
    const r = node(target, "factory/bin/gate.ts", "7", target);
    assert.equal(r.code, 1);
    assert.match(r.out, /another run holds .*gate\.lock/);
    assert.ok(fs.existsSync(held));
    fs.rmSync(held);
    node(target, "factory/bin/gate.ts", "7", target);
    assert.ok(!fs.existsSync(held), "a gate that ends, however it ends, releases its own lock");
  });

  describe("a repo from when the factory had its own worktree engine", () => {
    const OLD = "factory/worktree.json";
    const CONFIG = "worktree.config.json";
    const RETIRED = ["factory/bin/worktree.ts", "factory/src/worktree.ts", "factory/src/sweep.ts"];
    const config = () => JSON.parse(fs.readFileSync(at(CONFIG), "utf8")) as Record<string, unknown>;
    const refused = (why: RegExp) => {
      const before = fs.readFileSync(at("factory.lock.json"), "utf8");
      const r = install();
      assert.equal(r.code, 1);
      assert.match(r.out, why);
      assert.equal(fs.readFileSync(at("factory.lock.json"), "utf8"), before, "nothing was changed");
    };

    it("gets no factory/worktree.json on a first install", () => assert.ok(!fs.existsSync(at(OLD))));

    it("loses the unedited starter and the retired engine files, and is told which setting no longer applies", () => {
      fs.writeFileSync(at(OLD), JSON.stringify({ base: "main", copy: [".env.local", ".env"], postSetup: [["npm", "ci", "--prefer-offline"]], devServer: null }, null, 2));
      for (const f of RETIRED) fs.writeFileSync(at(f), "// old\n");
      const { out } = install();
      assert.match(out, /removed factory\/worktree\.json/);
      assert.match(out, /"copy" is \["\.env\.local","\.env"\], but worktree\.config\.json has \[\]/);
      for (const f of [OLD, ...RETIRED]) assert.ok(!fs.existsSync(at(f)), f);
    });

    it("loses one that says the same as worktree.config.json", () => {
      const { postSetup } = config();
      fs.writeFileSync(at(OLD), JSON.stringify({ postSetup }));
      assert.match(install().out, /removed factory\/worktree\.json/);
      assert.ok(!fs.existsSync(at(OLD)));
    });

    it("is refused while the two differ, naming each difference, before anything is changed", () => {
      fs.writeFileSync(at(OLD), JSON.stringify({ base: "develop", copy: [".env"] }));
      refused(/"base" is "develop"[^]*"copy" is \["\.env"\][^]*"postSetup" is \[\]/);
      assert.ok(fs.existsSync(at(OLD)));
      fs.rmSync(at(OLD));
    });

    it("is refused when worktree.config.json has a key the engine does not know", () => {
      const kept = fs.readFileSync(at(CONFIG), "utf8");
      fs.writeFileSync(at(CONFIG), JSON.stringify({ ...config(), devserver: null }));
      refused(/worktree\.config\.json: unknown key "devserver"/);
      fs.writeFileSync(at(CONFIG), kept);
    });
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
