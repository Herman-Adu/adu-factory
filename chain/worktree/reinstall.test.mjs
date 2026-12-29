import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { tempDir } from "../test-fixtures.mjs";
import { beforeEach, describe, expect, it } from "../test-kit.mjs";
import { recordedGates } from "./record.mjs";
import { checkReinstall, reinstallVerdict } from "./reinstall.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");
const MANIFEST = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "factory", "src", "chain-manifest.mjs");

describe("reinstallVerdict", () => {
  const sha = createHash("sha256").update("old\n").digest("hex");
  const shipped = new Map([["scripts/a.mjs", "A\n"], ["factory/src/b.ts", "B\n"]]);
  const base = { shipped, starters: new Set(), previous: new Map([["scripts/old.mjs", sha]]), before: () => "old\n", read: (p) => ({ "scripts/a.mjs": "A\r\n", "factory/src/b.ts": "B\n" })[p] ?? null };
  const lock = { path: "factory.lock.json", status: "M" };

  it("accepts files that match, the lock and the hand-off doc", () => {
    const v = reinstallVerdict({ ...base, changed: [lock, { path: "docs/STATE.md", status: "M" }, { path: "scripts/a.mjs", status: "M" }, { path: "scripts/old.mjs", status: "D" }] });
    expect(v.reinstall).toBe(true);
  });
  it("accepts the record of the project's addenda, which an install writes, but not an addendum", () => {
    const with_ = (p) => reinstallVerdict({ ...base, changed: [lock, { path: "scripts/a.mjs", status: "M" }, { path: p, status: "A" }] });
    expect(with_("factory/addenda/addenda.lock.json").reinstall).toBe(true);
    expect(with_("factory/addenda/approver.addendum.md").reinstall).toBe(false);
  });
  it("refuses an edited file", () => {
    const v = reinstallVerdict({ ...base, read: () => "edited\n", changed: [lock, { path: "scripts/a.mjs", status: "M" }] });
    expect(v.reinstall).toBe(false);
    expect(v.reason).toContain("scripts/a.mjs");
  });
  it("refuses an extra file", () => {
    expect(reinstallVerdict({ ...base, changed: [lock, { path: "src/app.ts", status: "A" }] }).reinstall).toBe(false);
  });
  it("refuses a deletion the template did not retire", () => {
    expect(reinstallVerdict({ ...base, changed: [lock, { path: "scripts/a.mjs", status: "D" }] }).reinstall).toBe(false);
  });
  it("refuses a retired file that was edited before its deletion", () => {
    const v = reinstallVerdict({ ...base, before: () => "customised\n", changed: [lock, { path: "scripts/a.mjs", status: "M" }, { path: "scripts/old.mjs", status: "D" }] });
    expect(v.reinstall).toBe(false);
    expect(v.reason).toContain("scripts/old.mjs");
  });
  it("refuses a range of only the lock and a retired-file deletion", () => {
    expect(reinstallVerdict({ ...base, changed: [lock, { path: "scripts/old.mjs", status: "D" }] }).reinstall).toBe(false);
  });
  it("refuses a range where only the lock and hand-off doc changed", () => {
    expect(reinstallVerdict({ ...base, changed: [lock, { path: "docs/STATE.md", status: "M" }] }).reinstall).toBe(false);
  });
  describe("a starter, which the project may edit", () => {
    const doc = "docs/agents/rungs.md";
    const starter = { ...base, shipped: new Map([[doc, "new\n"]]), starters: new Set([doc]), read: () => "new\n" };
    const verdict = (over) => reinstallVerdict({ ...starter, previous: new Map([[doc, sha]]), changed: [lock, { path: doc, status: "M" }], ...over });

    it("accepts an upgrade of an untouched one", () => {
      expect(verdict({}).reinstall).toBe(true);
    });
    it("accepts one the install added", () => {
      expect(verdict({ before: () => null, previous: new Map(), changed: [lock, { path: doc, status: "A" }] }).reinstall).toBe(true);
    });
    it("refuses one the project had deleted: install would not have brought it back", () => {
      expect(verdict({ before: () => null, changed: [lock, { path: doc, status: "A" }] }).reinstall).toBe(false);
    });
    it("refuses one whose edits were replaced: install would have kept them", () => {
      const v = verdict({ before: () => "ours\n" });
      expect(v.reinstall).toBe(false);
      expect(v.reason).toContain(doc);
    });
    it("refuses one the lock had no hash for: nothing shows it was untouched", () => {
      expect(verdict({ previous: new Map() }).reinstall).toBe(false);
    });
  });
  it("refuses a range that does not touch the lock", () => {
    expect(reinstallVerdict({ ...base, changed: [{ path: "docs/STATE.md", status: "M" }] }).reinstall).toBe(false);
  });
});

describe("checkReinstall", () => {
  let dir;
  let template;
  let repo;
  let sha;
  const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const put = (root, rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  const lock = (over = {}) => JSON.stringify({ schemaVersion: 1, template: "Herman-Adu/adu-factory", sha, installedAt: "x", chain: {}, ...over });

  beforeEach(() => {
    dir = tempDir("reinstall-");
    template = path.join(dir, "template");
    repo = path.join(dir, "repo");
    fs.mkdirSync(template);
    git(template, "init", "-q", "-b", "main");
    put(template, "factory/src/chain-manifest.mjs", fs.readFileSync(MANIFEST, "utf8"));
    for (const f of ["worktree.mjs", "verify.mjs", "rungs-stop-hook.mjs", "skills-vendor.mjs"]) put(template, `chain/${f}`, `// ${f}\n`);
    for (const f of ["CLAUDE.md", "AGENTS.md", "worktree.config.json"]) put(template, `chain/templates/${f}`, `${f}\n`);
    git(template, "add", "-A");
    git(template, "commit", "-q", "-m", "t");
    sha = git(template, "rev-parse", "HEAD");

    fs.mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    put(repo, "scripts/worktree.mjs", "// old\n");
    put(repo, "factory.lock.json", lock({ sha: "0".repeat(40) }));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
    git(repo, "checkout", "-q", "-b", "feat/1-x");
  });

  const reinstall = (opts = {}) => {
    put(repo, "scripts/worktree.mjs", "// worktree.mjs\n");
    put(repo, "factory.lock.json", lock());
    for (const [rel, text] of Object.entries(opts.files ?? {})) put(repo, rel, text);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "reinstall");
    return checkReinstall({ cwd: repo, base: "main", templateUrl: opts.url ?? template });
  };

  it("passes a pure re-install", async () => {
    expect((await reinstall()).reinstall).toBe(true);
  });
  it("passes a re-install that upgraded an untouched station doc, filled with the repo's name", async () => {
    git(repo, "remote", "add", "origin", "https://github.com/acme/widgets.git");
    put(template, "chain/docs-agents/tracker.md", "new, on {{repo}}\n");
    git(template, "add", "-A");
    git(template, "commit", "-q", "-m", "doc");
    sha = git(template, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "main");
    put(repo, "docs/agents/tracker.md", "old\n");
    put(repo, "factory.lock.json", lock({ sha: "0".repeat(40), starters: { "docs/agents/tracker.md": { text: createHash("sha256").update("old\n").digest("hex") } } }));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "installed");
    git(repo, "checkout", "-q", "-B", "feat/1-x");
    const v = await reinstall({ files: { "docs/agents/tracker.md": "new, on acme/widgets\n" } });
    expect(v.reason).toContain("every changed file matches");
    expect(v.reinstall).toBe(true);
  });
  it("reads the repo's name from the lock before the range where this checkout has no GitHub origin", async () => {
    put(template, "chain/docs-agents/tracker.md", "on {{repo}}\n");
    git(template, "add", "-A");
    git(template, "commit", "-q", "-m", "doc");
    sha = git(template, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "main");
    put(repo, "factory.lock.json", lock({ sha: "0".repeat(40), repo: "acme/widgets" }));
    git(repo, "commit", "-qam", "installed");
    git(repo, "checkout", "-q", "-B", "feat/1-x");
    expect((await reinstall({ files: { "docs/agents/tracker.md": "on acme/widgets\n" } })).reinstall).toBe(true);
    expect((await reinstall({ files: { "docs/agents/tracker.md": "on evil/repo\n", "factory.lock.json": lock({ repo: "evil/repo" }) } })).reinstall).toBe(false);
  });
  // The CLI has no template argument, so git itself is told to read the GitHub URL from the local template.
  const cli = (...args) =>
    spawnSync(process.execPath, [ENGINE, "reinstall", ...args], {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${template}.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/Herman-Adu/adu-factory.git" },
    });
  const reviewRecorded = () => recordedGates(repo, [git(repo, "rev-parse", "HEAD")]).review;

  it("the command records a re-install of the whole branch as reviewed", async () => {
    put(repo, "worktree.config.json", JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] } }));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "config");
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    await reinstall();
    expect(cli().status).toBe(0);
    expect(reviewRecorded()).toBe(true);
  });

  it("a re-install on top of other commits does not record them as reviewed", async () => {
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    put(repo, "worktree.config.json", JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] } }));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "unreviewed");
    await reinstall();
    expect(cli("HEAD~1").status).toBe(0);
    expect(reviewRecorded()).toBe(false);
  });

  it("a verdict stands when the review cannot be recorded", async () => {
    await reinstall();
    const res = cli("main"); // no origin/main and no config: nothing to compare the range with
    expect(res.status).toBe(0);
    expect(res.stderr).toMatch(/could not record the review/);
    expect(reviewRecorded()).toBe(false);
  });

  it("refuses an installed file edited together with its hash", async () => {
    const v = await reinstall({ files: { "scripts/worktree.mjs": "// edited\n", "factory.lock.json": lock({ chain: { "scripts/worktree.mjs": createHash("sha256").update("// edited\n").digest("hex") } }) } });
    expect(v.reinstall).toBe(false);
    expect(v.reason).toContain("scripts/worktree.mjs");
  });
  it("refuses an extra file", async () => {
    const v = await reinstall({ files: { "src/app.ts": "x\n" } });
    expect(v.reinstall).toBe(false);
    expect(v.reason).toContain("src/app.ts");
  });
  it("refuses a customised retired file when the base later restores it", async () => {
    const orig = createHash("sha256").update("orig\n").digest("hex");
    git(repo, "checkout", "-q", "main");
    put(repo, "scripts/old.mjs", "custom\n");
    put(repo, "factory.lock.json", lock({ sha: "0".repeat(40), chain: { "scripts/old.mjs": orig } }));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "customised");
    git(repo, "checkout", "-q", "-B", "feat/1-x");
    git(repo, "checkout", "-q", "main");
    put(repo, "scripts/old.mjs", "orig\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "restored on main");
    git(repo, "checkout", "-q", "feat/1-x");
    fs.rmSync(path.join(repo, "scripts/old.mjs"));
    const v = await reinstall();
    expect(v.reinstall).toBe(false);
    expect(v.reason).toContain("scripts/old.mjs");
  });
  it("refuses without fetching when the lock is not in the range", async () => {
    put(repo, "src/app.ts", "x\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "feature");
    const v = await checkReinstall({ cwd: repo, base: "main", templateUrl: path.join(dir, "missing") });
    expect(v.reinstall).toBe(false);
    expect(v.reason).toContain("is not in the range");
  });
  it("refuses an added symlink whose target is the template text", async () => {
    put(repo, "scripts/worktree.mjs", "// worktree.mjs\n");
    put(repo, "factory.lock.json", lock());
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo, input: "// verify.mjs\n", encoding: "utf8" }).trim();
    git(repo, "add", "-A");
    git(repo, "update-index", "--add", "--cacheinfo", `120000,${blob},scripts/verify.mjs`);
    git(repo, "commit", "-q", "-m", "link");
    git(repo, "reset", "-q", "--hard");
    const v = await checkReinstall({ cwd: repo, base: "main", templateUrl: template });
    expect(v.reinstall).toBe(false);
    expect(v.reason).toContain("scripts/verify.mjs");
  });
  it("refuses when the template is unreachable", async () => {
    const v = await reinstall({ url: path.join(dir, "missing") });
    expect(v.reinstall).toBe(false);
    expect(v.reason).toMatch(/could not check/);
  });
  it("refuses an untracked file even where git is configured to hide them", async () => {
    git(repo, "config", "status.showUntrackedFiles", "no");
    await reinstall();
    put(repo, "scratch.txt", "x\n");
    const v = await checkReinstall({ cwd: repo, base: "main", templateUrl: template });
    expect(v.reason).toMatch(/uncommitted/);
  });
  it("refuses uncommitted changes", async () => {
    expect((await reinstall()).reinstall).toBe(true);
    put(repo, "scratch.txt", "x\n");
    const v = await checkReinstall({ cwd: repo, base: "main", templateUrl: template });
    expect(v.reinstall).toBe(false);
    expect(v.reason).toMatch(/uncommitted/);
  });
  it("refuses a lock that names another template", async () => {
    const v = await reinstall({ files: { "factory.lock.json": lock({ template: "evil/repo" }) } });
    expect(v.reinstall).toBe(false);
  });
});
