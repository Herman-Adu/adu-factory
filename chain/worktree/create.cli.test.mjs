// `create` on a branch that already has a worktree: the setup runs again, over a tree someone worked in. A real repo with a
// bare origin and real processes; `gh` is answered by a preload, so no network.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { fakeGh } from "../fake-gh.mjs";
import { EXIT_WITH_TEST, freePorts, tempDir } from "../test-fixtures.mjs";
import { beforeEach, describe, expect, it } from "../test-kit.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");

let base;
let repo;
let tree;
let gh;
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "ignore" });
const run = (...args) => spawnSync(process.execPath, [...gh, ENGINE, ...args], { cwd: repo, encoding: "utf8" });
const create = (...flags) => run("create", "feat/7-x", ...flags);
const inRepo = (rel) => path.join(repo, rel);
const inTree = (rel) => path.join(tree, rel);
const read = (file) => fs.readFileSync(file, "utf8");
const lastLine = (res) => res.stdout.trim().split(/\r?\n/).at(-1);
const configure = (config) => fs.writeFileSync(inRepo("worktree.config.json"), JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] }, ...config }));

beforeEach(() => {
  base = fs.realpathSync.native(tempDir("create-cli-"));
  repo = path.join(base, "repo");
  tree = path.join(base, "worktrees", "feat-7-x");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(inRepo("tracked.txt"), "committed");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  git(base, "clone", "-q", "--bare", repo, "origin.git");
  git(repo, "remote", "add", "origin", path.join(base, "origin.git"));
  git(repo, "fetch", "-q", "origin");
  gh = fakeGh(base, `return JSON.stringify({ number: 7, title: "x", state: "open", labels: [] });`);
});

describe("worktree.mjs create on a branch that has a worktree", { timeout: 120_000 }, () => {
  it("runs the repo's setup again, so that it can clear what an earlier session built", () => {
    const setup = path.join(base, "setup.mjs");
    fs.writeFileSync(setup, `import fs from "node:fs"; fs.rmSync("cache", { recursive: true, force: true }); fs.appendFileSync("setups.txt", "ran\\n");`);
    configure({ postSetup: [["node", setup]] });
    expect(create().status).toBe(0);
    fs.mkdirSync(inTree("cache"));

    const again = create();
    expect(again.status).toBe(0);
    expect(path.resolve(lastLine(again))).toBe(tree);
    expect(fs.existsSync(inTree("cache"))).toBe(false);
    expect(read(inTree("setups.txt"))).toBe("ran\nran\n");
  });

  it("keeps a copied file that was edited there and says so, and copies one that is missing", () => {
    configure({ copy: ["edited.env", "missing.env"] });
    fs.writeFileSync(inRepo("edited.env"), "main");
    expect(create().status).toBe(0);
    expect(read(inTree("edited.env"))).toBe("main");
    fs.writeFileSync(inTree("edited.env"), "mine");
    fs.writeFileSync(inRepo("missing.env"), "new");

    const again = create();
    expect(again.status).toBe(0);
    expect(again.stderr).toContain("worktree: kept edited.env");
    expect(read(inTree("edited.env"))).toBe("mine");
    expect(read(inTree("missing.env"))).toBe("new");
  });

  it("with --recopy copies over an edited file: the factory's jobs must not see a builder's edit that no diff shows", () => {
    configure({ copy: ["edited.env"] });
    fs.writeFileSync(inRepo("edited.env"), "main");
    expect(create("--recopy").status).toBe(0);
    fs.writeFileSync(inTree("edited.env"), "mine");

    expect(create("--recopy").status).toBe(0);
    expect(read(inTree("edited.env"))).toBe("main");
  });

  it("refuses a flag it does not know, and makes nothing", () => {
    configure({});
    for (const args of [["--recopi"], ["main", "--recopi"]]) {
      const res = create(...args);
      expect(res.status).toBe(2);
      expect(res.stderr).toMatch(/Unknown option '--recopi'[^]*usage: create/);
    }
    expect(create("main", "extra").stderr).toContain("usage: create");
    expect(fs.existsSync(tree)).toBe(false);
  });

  it("gives a new worktree the main checkout's version of a tracked file that is listed in copy", () => {
    configure({ copy: ["tracked.txt"] });
    fs.writeFileSync(inRepo("tracked.txt"), "local");
    expect(create().status).toBe(0);
    expect(read(inTree("tracked.txt"))).toBe("local");
  });

  it("finishes the copies of a first create that stopped half-way as a new worktree gets them", () => {
    configure({ copy: ["blocked", "tracked.txt"] });
    fs.writeFileSync(inRepo("tracked.txt"), "local");
    fs.mkdirSync(inRepo("blocked")); // a folder cannot be copied, so the first run ends before tracked.txt
    expect(create().status).toBe(1);
    expect(read(inTree("tracked.txt"))).toBe("committed");
    fs.rmdirSync(inRepo("blocked"));

    expect(create().status).toBe(0);
    expect(read(inTree("tracked.txt"))).toBe("local");
    fs.writeFileSync(inTree("tracked.txt"), "mine");
    expect(create().status).toBe(0);
    expect(read(inTree("tracked.txt"))).toBe("mine");
  });

  it("refuses a branch that is checked out in the main checkout, and runs no setup there", () => {
    configure({ postSetup: [["node", "-e", "process.exit(9)"]] });
    git(repo, "checkout", "-q", "-b", "feat/7-x");
    const res = create();
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/feat\/7-x is checked out in the main checkout/);
    expect(res.stderr).not.toContain("setup step failed");
  });

  it("says how to bring back a worktree whose folder is gone, and that works", () => {
    configure({});
    expect(create().status).toBe(0);
    fs.rmSync(tree, { recursive: true, force: true });
    const res = create();
    expect(res.status).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("git worktree add --force");
    git(repo, "worktree", "add", "--force", tree, "feat/7-x");
    expect(create().status).toBe(0);
  });

  it("does not run the setup while something it cannot tell apart from the worktree's server holds its port", async () => {
    const [port] = await freePorts(1);
    configure({ postSetup: [["node", "-e", "require('fs').writeFileSync('ran.txt','')"]] });
    expect(create().status).toBe(0);
    fs.rmSync(inTree("ran.txt"));
    const server = path.join(base, "server.mjs");
    fs.writeFileSync(server, `import http from "node:http"; http.createServer((q, r) => r.end("ok")).listen(${port}, () => console.log("up"));${EXIT_WITH_TEST}`);
    const holder = spawn(process.execPath, [server], { cwd: base });
    try {
      await once(holder.stdout, "data");
      const gone = spawnSync(process.execPath, ["-e", ""]).pid;
      fs.writeFileSync(inTree(".dev-server.json"), JSON.stringify({ servers: [{ name: null, port, pid: gone, startedAt: Date.now() }] }));
      const res = create();
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(new RegExp(`:${port}.*may be this worktree's own server`));
      expect(fs.existsSync(inTree("ran.txt"))).toBe(false);
    } finally {
      holder.kill();
    }
  });

  it("stops the worktree's own dev server before the setup runs", async () => {
    const [port] = await freePorts(1);
    const server = path.join(base, "server.mjs");
    fs.writeFileSync(server, `import http from "node:http"; http.createServer((q, r) => r.end("ok")).listen(${port});${EXIT_WITH_TEST}`);
    const setup = path.join(base, "setup.mjs");
    fs.writeFileSync(setup, `import fs from "node:fs"; const up = await fetch("http://localhost:${port}/").then(() => "up", () => "down"); fs.writeFileSync("server.txt", up);`);
    configure({ postSetup: [["node", setup]], devServer: { command: ["node", server], port } });
    expect(create().status).toBe(0);
    expect(run("dev", "start", tree).status).toBe(0);

    expect(create().status).toBe(0);
    expect(read(inTree("server.txt"))).toBe("down");
    expect(fs.existsSync(inTree(".dev-server.json"))).toBe(false);
  });
});
