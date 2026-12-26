// What a finished job leaves behind: rules with stubbed git, then the real git half against a real repository.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import { EXIT_WITH_TEST } from "../../chain/test-fixtures.mjs";
import { cleanupJob, type CleanupDeps } from "../src/cleanup.ts";
import { gitCleanupDeps } from "../src/cleanup-observe.ts";

function stub(over: Partial<CleanupDeps> = {}) {
  const log: string[] = [];
  const deps: CleanupDeps = {
    findBranch: () => "feat/7-x",
    removeWorktree: (b) => { log.push(`remove ${b}`); },
    deleteLocalBranch: (b) => { log.push(`local ${b}`); },
    deleteRemoteBranch: (b) => { log.push(`remote ${b}`); },
    ...over,
  };
  return { deps, log };
}

describe("cleanupJob: the rules", () => {
  it("removes the worktree, then deletes the local and remote branch", () => {
    const s = stub();
    assert.deepEqual(cleanupJob(7, s.deps), []);
    assert.deepEqual(s.log, ["remove feat/7-x", "local feat/7-x", "remote feat/7-x"]);
  });

  it("keeps both branches when the worktree is not removed, and says why", () => {
    const s = stub({ removeWorktree: () => { throw new Error("/wt has uncommitted or untracked files"); } });
    const problems = cleanupJob(7, s.deps);
    assert.deepEqual(s.log, []);
    assert.equal(problems.length, 1);
    assert.match(problems.join(), /branch feat\/7-x.*kept: \/wt has uncommitted or untracked files/);
  });

  it("with nothing to clean, does nothing", () => {
    const s = stub({ findBranch: () => null });
    assert.deepEqual(cleanupJob(7, s.deps), []);
    assert.deepEqual(s.log, []);
  });

  it("reports each failure and carries on, never throwing", () => {
    const s = stub({ deleteLocalBranch: () => { throw new Error("locked"); } });
    const problems = cleanupJob(7, s.deps);
    assert.match(problems.join(), /local branch feat\/7-x: locked/);
    assert.ok(s.log.includes("remote feat/7-x"));
    assert.equal(cleanupJob(7, stub({ findBranch: () => { throw new Error("git gone"); } }).deps).length, 1);
  });
});

describe("gitCleanupDeps: against a real repository and remote", { timeout: 120_000 }, () => {
  const engine = path.resolve(import.meta.dirname, "../../scripts/worktree.mjs");
  const undo: Array<() => void> = [];
  afterEach(() => { for (const f of undo.splice(0).reverse()) f(); });

  const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  function repo() {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-test-")));
    undo.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const remote = path.join(dir, "remote.git");
    const root = path.join(dir, "repo");
    git(dir, "init", "--bare", "-b", "main", remote);
    git(dir, "clone", remote, root);
    git(root, "config", "user.email", "t@example.com");
    git(root, "config", "user.name", "t");
    git(root, "config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(root, "a.txt"), "a");
    fs.writeFileSync(path.join(root, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] } }));
    git(root, "add", ".");
    git(root, "commit", "-m", "init");
    git(root, "push", "origin", "main");
    const wt = path.join(dir, "worktrees", "feat-7-x");
    git(root, "worktree", "add", "-b", "feat/7-x", wt);
    git(wt, "push", "origin", "feat/7-x");
    return { dir, root, wt, remote };
  }
  const freeTcpPort = () => new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
  /** A dev server whose command line does not name the worktree: only the engine's record says whose it is. */
  async function withDevServer({ dir, root }: ReturnType<typeof repo>): Promise<number> {
    const port = await freeTcpPort();
    const server = path.join(dir, "server.mjs");
    fs.writeFileSync(server, `import http from "node:http"; http.createServer((q, r) => r.end("ok")).listen(${port});${EXIT_WITH_TEST}`);
    const config = { schemaVersion: 1, devServer: { command: ["node", server], port }, verify: { steps: ["test"] } };
    fs.writeFileSync(path.join(root, "worktree.config.json"), JSON.stringify(config));
    return port;
  }
  const answers = (port: number) => fetch(`http://localhost:${port}/`).then((r) => r.ok, () => false);
  const trees = (root: string) => git(root, "worktree", "list", "--porcelain");
  const branches = (root: string) => git(root, "branch", "--list");
  const remotes = (remote: string) => git(remote, "branch", "--list");

  it("leaves no worktree and no branch, local or remote", () => {
    const { root, wt, remote } = repo();
    assert.deepEqual(cleanupJob(7, gitCleanupDeps(root)), []);
    assert.ok(!trees(root).includes("feat/7-x"));
    assert.ok(!fs.existsSync(wt));
    assert.ok(!branches(root).includes("feat/7-x"));
    assert.ok(!remotes(remote).includes("feat/7-x"));
  });

  it("is not an error when the remote branch is already gone", () => {
    const { root, remote } = repo();
    git(remote, "branch", "-D", "feat/7-x");
    assert.deepEqual(cleanupJob(7, gitCleanupDeps(root)), []);
    assert.ok(!branches(root).includes("feat/7-x"));
  });

  it("keeps a dirty worktree and its branches, and names the path", () => {
    const { root, wt, remote } = repo();
    fs.writeFileSync(path.join(wt, "stray.txt"), "unsaved");
    const problems = cleanupJob(7, gitCleanupDeps(root));
    assert.ok(problems.join().includes(wt.replaceAll("\\", "/")), problems.join());
    assert.ok(fs.existsSync(path.join(wt, "stray.txt")));
    assert.ok(branches(root).includes("feat/7-x"));
    assert.ok(remotes(remote).includes("feat/7-x"));
  });

  it("stops the job's dev server first, also when the worktree is then kept as dirty", async () => {
    const r = repo();
    const port = await withDevServer(r);
    undo.push(() => { if (fs.existsSync(path.join(r.wt, ".dev-server.json"))) spawnSync(process.execPath, [engine, "dev", "stop", r.wt], { cwd: r.root }); });
    assert.equal(spawnSync(process.execPath, [engine, "dev", "start", r.wt], { cwd: r.root, encoding: "utf8" }).status, 0);
    assert.equal(await answers(port), true);

    fs.writeFileSync(path.join(r.wt, "stray.txt"), "unsaved");
    assert.match(cleanupJob(7, gitCleanupDeps(r.root)).join(), /stray\.txt/);
    assert.equal(await answers(port), false, "the job is over, so its server is too");
    assert.ok(fs.existsSync(path.join(r.wt, "stray.txt")));

    fs.rmSync(path.join(r.wt, "stray.txt"));
    assert.deepEqual(cleanupJob(7, gitCleanupDeps(r.root)), []);
    assert.ok(!fs.existsSync(r.wt));
  });

  it("stops the job's app environment, and keeps the worktree and branches while it cannot", () => {
    const { dir, root, wt, remote } = repo();
    const up = path.join(dir, "up");
    const off = path.join(dir, "off");
    const script = path.join(dir, "stack.mjs");
    fs.writeFileSync(script, `import fs from "node:fs"; const [up, off] = ${JSON.stringify([up, off])};
      if (process.argv[2] === "start") fs.writeFileSync(up, "");
      if (process.argv[2] === "stop") { if (fs.existsSync(off)) { console.error("engine is off"); process.exit(1); } fs.rmSync(up); }
      if (process.argv[2] === "status") console.log(JSON.stringify({ up: fs.existsSync(up), services: [] }));`);
    const command = (verb: string) => ["node", script, verb];
    const environment = { start: command("start"), stop: command("stop"), status: command("status") };
    fs.writeFileSync(path.join(root, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, environment, verify: { steps: ["test"] } }));
    assert.equal(spawnSync(process.execPath, [engine, "env", "start", wt], { cwd: root }).status, 0);

    fs.writeFileSync(off, "");
    assert.match(cleanupJob(7, gitCleanupDeps(root)).join(), /environment .* did not stop: .*engine is off/);
    assert.ok(fs.existsSync(up) && fs.existsSync(wt));
    assert.ok(branches(root).includes("feat/7-x") && remotes(remote).includes("feat/7-x"));

    fs.rmSync(off);
    assert.deepEqual(cleanupJob(7, gitCleanupDeps(root)), []);
    assert.ok(!fs.existsSync(up) && !fs.existsSync(wt));
  });

  it("does not kill a recorded pid that now belongs to another process", async () => {
    const r = repo();
    const port = await withDevServer(r);
    const other = spawn(process.execPath, ["-e", `setInterval(() => {}, 1000);${EXIT_WITH_TEST}`], { stdio: "ignore" });
    undo.push(() => other.kill());
    fs.writeFileSync(path.join(r.wt, ".dev-server.json"), JSON.stringify({ pid: other.pid, port, startedAt: Date.now() - 60_000 }));
    assert.deepEqual(cleanupJob(7, gitCleanupDeps(r.root)), []);
    assert.ok(process.kill(other.pid as number, 0), "still running");
    assert.ok(!fs.existsSync(r.wt));
  });

  it("refuses to remove the worktree it is run from", () => {
    const { root, wt } = repo();
    const cwd = process.cwd();
    undo.push(() => process.chdir(cwd));
    process.chdir(wt);
    assert.match(cleanupJob(7, gitCleanupDeps(root)).join(), /run from inside/);
    assert.ok(trees(root).includes("feat/7-x"));
  });

  it("keeps the branches while a worktree git no longer lists is still on disk", () => {
    const { root, wt } = repo();
    git(root, "worktree", "remove", wt);
    fs.mkdirSync(wt);
    assert.match(cleanupJob(7, gitCleanupDeps(root)).join(), /still on disk/);
    assert.ok(branches(root).includes("feat/7-x"));
  });

  it("does not touch another issue's branch", () => {
    const { root } = repo();
    git(root, "branch", "feat/70-y");
    assert.deepEqual(cleanupJob(7, gitCleanupDeps(root)), []);
    assert.ok(branches(root).includes("feat/70-y"));
  });
});
