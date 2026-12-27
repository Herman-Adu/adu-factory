// Teardown through the CLI, on real git and real processes: `cleanup` (finish-work's) takes the
// branch too, `remove` (the factory's) leaves it to the caller. Both stop the dev server first.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { fakeBin } from "../fake-bin.mjs";
import { EXIT_WITH_TEST, freePorts, tempDir } from "../test-fixtures.mjs";
import { afterEach, beforeEach, describe, expect, it } from "../test-kit.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");

let base;
let repo;
let tree;
const spawned = [];
beforeEach(() => {
  base = fs.realpathSync(tempDir("cleanup-cli-"));
  repo = path.join(base, "repo");
  tree = path.join(base, "worktrees", "feat-1-x");
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] } }));
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  git("worktree", "add", "-q", "-b", "feat/1-x", tree);
});
afterEach(() => {
  for (const c of spawned.splice(0)) c.kill();
  // A test that failed before its stop must not leave a server running.
  if (fs.existsSync(path.join(tree, ".dev-server.json"))) run("dev", "stop", tree);
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const run = (...args) => spawnSync(process.execPath, [ENGINE, ...args], { cwd: repo, encoding: "utf8" });
const branches = () => execFileSync("git", ["branch", "--list", "feat/1-x"], { cwd: repo, encoding: "utf8" }).trim();

/** Give the repo a dev server whose command line does not name the worktree: only the record says whose it is. */
async function withDevServer(extra = "") {
  const [port] = await freePorts(1);
  const server = path.join(base, "server.mjs");
  fs.writeFileSync(server, `import http from "node:http"; http.createServer((q, r) => r.end("ok")).listen(${port});${extra}${EXIT_WITH_TEST}`);
  const devServer = { command: ["node", server], port };
  fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, devServer, verify: { steps: ["test"] } }));
  return port;
}
const answers = (port) => fetch(`http://localhost:${port}/`).then((r) => r.ok, () => false);

describe("worktree.mjs dev start --port", { timeout: 120_000 }, () => {
  // Each stand-in treats arguments as the real one does (docs in package-manager.test.mjs): npm drops the first `--`
  // and would read a flag before it as its own; pnpm and Yarn 2 and later hand everything over, a `--` included.
  const PM = `const [pm, , , ...rest] = process.argv.slice(2);
const args = pm === "npm" ? rest.slice(rest.indexOf("--") + 1 || rest.length) : rest;
if (args[0] !== "-p") throw new Error("the script got " + JSON.stringify(args));
require("http").createServer((q, r) => r.end("ok")).listen(Number(args[1]));${EXIT_WITH_TEST}`;

  it.each(["npm", "pnpm", "yarn"])("the port reaches the script under %s", async (pm) => {
    const env = fakeBin(path.join(base, "bin"), ["npm", "pnpm", "yarn"], PM);
    const devServer = { command: [pm, "run", "dev"], port: (await freePorts(1))[0] };
    fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, devServer, verify: { steps: ["test"] } }));
    const [port] = await freePorts(1);
    const up = spawnSync(process.execPath, [ENGINE, "dev", "start", tree, "--port", String(port)], { cwd: repo, encoding: "utf8", env, timeout: 90_000 });
    expect(up.stdout + up.stderr).toContain(`up: http://localhost:${port}`);
    expect(run("dev", "stop", tree).status).toBe(0);
  });
});

describe("worktree.mjs cleanup", () => {
  it("removes the worktree and its branch when the repo has no devServer", () => {
    const res = run("cleanup", "feat/1-x");
    expect(res.stderr).not.toContain("no devServer");
    expect(res.status).toBe(0);
    expect(fs.existsSync(tree)).toBe(false);
    expect(branches()).toBe("");
  });
});

describe("worktree.mjs remove", { timeout: 120_000 }, () => {
  it("stops the worktree's dev server, removes the worktree and leaves the branch", async () => {
    const port = await withDevServer();
    const up = run("dev", "start", tree);
    expect(up.status).toBe(0);
    expect(await answers(port)).toBe(true);

    const res = run("remove", "feat/1-x");
    expect(res.stderr).toContain(`:${port} is free`);
    expect(res.status).toBe(0);
    expect(await answers(port)).toBe(false);
    expect(fs.existsSync(tree)).toBe(false);
    expect(branches()).toContain("feat/1-x");
  });

  it("stops a server it started also when the config has none any more", async () => {
    const port = await withDevServer();
    expect(run("dev", "start", tree).status).toBe(0);
    fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] } }));
    expect(run("remove", "feat/1-x").status).toBe(0);
    expect(await answers(port)).toBe(false);
  });

  it("leaves the server of a worktree it will not remove running", async () => {
    const port = await withDevServer();
    expect(run("dev", "start", tree).status).toBe(0);
    execFileSync("git", ["worktree", "lock", tree], { cwd: repo });
    const res = run("remove", "feat/1-x");
    expect(res.stderr).toContain("is locked");
    expect(res.status).toBe(1);
    expect(await answers(port)).toBe(true);
  });

  it("does not kill a recorded pid that now belongs to another process", async () => {
    const port = await withDevServer();
    const other = spawn(process.execPath, ["-e", `setInterval(() => {}, 1000);${EXIT_WITH_TEST}`], { stdio: "ignore" });
    spawned.push(other);
    fs.writeFileSync(path.join(tree, ".dev-server.json"), JSON.stringify({ pid: other.pid, port, startedAt: Date.now() - 60_000 }));

    const res = run("remove", "feat/1-x");
    expect(res.stderr).toContain(`pid ${other.pid} in the pid file is not this worktree's server any more; not killed`);
    expect(res.status).toBe(0);
    process.kill(other.pid, 0); // throws if it died
    expect(fs.existsSync(tree)).toBe(false);
  });

  // Windows kills outright, so nothing survives there.
  it("keeps the worktree while its server survives the kill, also on a second try", { skip: process.platform === "win32" }, async () => {
    const port = await withDevServer(' process.on("SIGTERM", () => {});');
    expect(run("dev", "start", tree).status).toBe(0);
    const { pid } = JSON.parse(fs.readFileSync(path.join(tree, ".dev-server.json"), "utf8")).servers[0];
    spawned.push({ kill: () => process.kill(pid, "SIGKILL") });
    for (const attempt of [1, 2]) {
      const res = run("remove", "feat/1-x");
      expect(`${attempt}: exit ${res.status}`).toBe(`${attempt}: exit 1`);
      expect(res.stderr).toContain(`pid ${pid}, this worktree's server, which did not stop`);
      expect(fs.existsSync(tree)).toBe(true);
    }
    expect(await answers(port)).toBe(true);
  });

  it("frees the port the server was started on, not only the configured one", async () => {
    await withDevServer();
    const [port] = await freePorts(1);
    // The launcher is gone and its server lives on, so the port is all that leads to it.
    const orphan = spawn(process.execPath, ["-e", `require("http").createServer((q, r) => r.end("ok")).listen(${port}, () => process.send("up"));${EXIT_WITH_TEST}`, tree], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    spawned.push(orphan);
    await new Promise((resolve) => orphan.once("message", resolve));
    fs.writeFileSync(path.join(tree, ".dev-server.json"), JSON.stringify({ pid: 2 ** 30, port, startedAt: Date.now() }));

    const res = run("remove", "feat/1-x");
    expect(res.stderr).toContain(`:${port} is free`);
    expect(res.status).toBe(0);
    expect(await answers(port)).toBe(false);
  });

  it("keeps a worktree with uncommitted files, and names them", () => {
    fs.writeFileSync(path.join(tree, "stray.txt"), "unsaved");
    const res = run("remove", "feat/1-x");
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/uncommitted or untracked files[\s\S]*stray\.txt/);
    expect(fs.existsSync(path.join(tree, "stray.txt"))).toBe(true);
  });

  it("is done when no worktree has the branch, but not while its directory is still on disk", () => {
    execFileSync("git", ["worktree", "remove", tree], { cwd: repo });
    expect(run("remove", "feat/1-x").status).toBe(0);
    fs.mkdirSync(tree);
    const res = run("remove", "feat/1-x");
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("is still on disk");
  });
});

describe("worktree.mjs remove, with a link that leaves the worktree", { timeout: 120_000 }, () => {
  const UPLOADS = "app/public/uploads";
  const inTree = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: tree, stdio: "ignore" });
  const link = (target, at) => fs.symlinkSync(target, at, "junction"); // a symlink everywhere but on Windows
  let shared;
  // A folder git ignores but for its placeholder, shared with the main checkout: nothing in git can bring its files back.
  beforeEach(() => {
    shared = path.join(repo, UPLOADS);
    fs.mkdirSync(path.join(tree, UPLOADS), { recursive: true });
    fs.writeFileSync(path.join(tree, UPLOADS, ".gitkeep"), "");
    fs.writeFileSync(path.join(tree, ".gitignore"), `${UPLOADS}/*\n!${UPLOADS}/.gitkeep\n`);
    inTree("add", "-A");
    inTree("commit", "-q", "-m", "uploads");
    fs.mkdirSync(shared, { recursive: true });
    fs.writeFileSync(path.join(shared, ".gitkeep"), "");
    fs.writeFileSync(path.join(shared, "photo.txt"), "the only copy");
  });
  const shareUploads = () => {
    fs.rmSync(path.join(tree, UPLOADS), { recursive: true });
    link(shared, path.join(tree, UPLOADS));
  };

  // On Linux git sees the symlink itself, so a folder with a tracked file in it cannot be one in a clean worktree.
  it("keeps the files on the other side of a junction", { skip: process.platform !== "win32" }, () => {
    shareUploads();
    const res = run("remove", "feat/1-x");
    expect(fs.readdirSync(shared).toSorted().join()).toBe(".gitkeep,photo.txt");
    expect(res.stderr).toContain(`unlinked ${UPLOADS}`);
    expect(res.status).toBe(0);
    expect(fs.existsSync(tree)).toBe(false);
  });

  // Git runs the first for a checkout, the second whenever it writes the index, as the status inside `worktree remove` can.
  for (const hook of ["post-checkout", "post-index-change"]) {
    it(`keeps the files when a ${hook} hook makes the link again`, { skip: process.platform !== "win32" }, () => {
      shareUploads();
      const again = path.join(base, "again.cjs");
      const at = JSON.stringify(path.join(tree, UPLOADS));
      fs.writeFileSync(again, `const fs = require("fs"); fs.rmSync(${at}, { recursive: true, force: true }); fs.symlinkSync(${JSON.stringify(shared)}, ${at}, "junction");`);
      fs.writeFileSync(path.join(repo, ".git", "hooks", hook), `#!/bin/sh\nexec node '${again.replaceAll("\\", "/")}'\n`, { mode: 0o755 });
      const res = run("remove", "feat/1-x");
      expect(fs.readdirSync(shared).toSorted().join()).toBe(".gitkeep,photo.txt");
      expect(res.status).toBe(0);
    });
  }

  it("removes a worktree whose tracked files git writes back with other line endings", { skip: process.platform !== "win32" }, () => {
    inTree("config", "core.autocrlf", "true");
    fs.writeFileSync(path.join(tree, UPLOADS, ".gitkeep"), "kept\n");
    inTree("commit", "-q", "-a", "-m", "text");
    fs.writeFileSync(path.join(shared, ".gitkeep"), "kept\n");
    shareUploads();
    const res = run("remove", "feat/1-x");
    expect(res.stderr).not.toContain("fatal");
    expect(res.status).toBe(0);
    expect(fs.existsSync(path.join(shared, "photo.txt"))).toBe(true);
  });

  it("removes a worktree whose link is spelled in another case than git has it", { skip: process.platform !== "win32" }, () => {
    fs.rmSync(path.join(tree, UPLOADS), { recursive: true });
    link(shared, path.join(tree, "app/public/Uploads"));
    const res = run("remove", "feat/1-x");
    expect(res.stderr).toContain("unlinked app/public/Uploads,");
    expect(res.status).toBe(0);
    expect(fs.existsSync(path.join(shared, "photo.txt"))).toBe(true);
  });

  it("names the link it took when the tracked files cannot be put back", { skip: process.platform !== "win32" }, () => {
    fs.writeFileSync(path.join(tree, ".gitattributes"), ".gitkeep filter=broken\n");
    inTree("add", "-A");
    inTree("commit", "-q", "-m", "filter");
    shareUploads();
    inTree("config", "filter.broken.smudge", "exit 1");
    inTree("config", "filter.broken.required", "true");
    inTree("config", "filter.broken.clean", "cat");
    const res = run("remove", "feat/1-x");
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/unlinked app\/public\/uploads,[\s\S]*the files git tracks there could not be put back/);
    expect(fs.existsSync(path.join(shared, "photo.txt"))).toBe(true);
  });

  // Two shared folders, and a file git was told not to look at that is missing from both sides of the second.
  it("puts back only what went with a link, and nothing through another link", { skip: process.platform !== "win32" }, () => {
    const two = path.join(repo, "two");
    fs.mkdirSync(path.join(tree, "two"));
    for (const name of [".gitkeep", "gone.txt"]) fs.writeFileSync(path.join(tree, "two", name), "");
    inTree("add", "-A");
    inTree("commit", "-q", "-m", "two");
    fs.mkdirSync(two);
    fs.writeFileSync(path.join(two, ".gitkeep"), "");
    inTree("update-index", "--assume-unchanged", "two/gone.txt");
    shareUploads();
    fs.rmSync(path.join(tree, "two"), { recursive: true });
    link(two, path.join(tree, "two"));
    const res = run("remove", "feat/1-x");
    expect(res.stderr).toContain("unlinked two,");
    expect(res.status).toBe(0);
    expect(fs.readdirSync(two).join()).toBe(".gitkeep");
  });

  describe("that git would not remove", () => {
    const at = () => path.join(tree, "node_modules", "media");
    beforeEach(() => {
      fs.writeFileSync(path.join(repo, ".git", "info", "exclude"), "node_modules/\n");
      fs.mkdirSync(path.dirname(at()), { recursive: true });
      link(shared, at());
    });
    const refused = (why) => {
      const res = run("remove", "feat/1-x");
      expect(res.stderr).toContain(why);
      expect(res.stderr).not.toContain("unlinked");
      expect(res.status).toBe(1);
      expect(fs.existsSync(path.join(at(), "photo.txt"))).toBe(true);
    };

    it("keeps the links of a locked worktree", () => {
      execFileSync("git", ["worktree", "lock", tree], { cwd: repo });
      refused("is locked");
    });

    it("keeps the links of a worktree with a submodule", () => {
      const other = path.join(base, "other");
      fs.cpSync(repo, other, { recursive: true, filter: (p) => path.basename(p) !== "worktrees" });
      inTree("-c", "protocol.file.allow=always", "submodule", "add", "-q", other, "sub");
      inTree("commit", "-q", "-m", "sub");
      refused("has a submodule");
    });

    it("keeps the links of the main checkout", () => {
      const own = path.join(repo, "node_modules", "media");
      fs.mkdirSync(path.dirname(own));
      link(shared, own);
      const res = spawnSync(process.execPath, [ENGINE, "remove", "main"], { cwd: tree, encoding: "utf8" });
      expect(res.stderr).toContain("is the main checkout");
      expect(res.status).toBe(1);
      expect(fs.existsSync(path.join(own, "photo.txt"))).toBe(true);
    });
  });

  it("keeps the files behind a link in an ignored folder, however deep", () => {
    fs.writeFileSync(path.join(repo, ".git", "info", "exclude"), "node_modules/\n");
    // On Linux a backslash is a letter like any other.
    const odd = process.platform === "win32" ? "pkg [é]" : "pkg\\ [é]";
    const deep = path.join(tree, "node_modules", ".store", odd);
    fs.mkdirSync(deep, { recursive: true });
    link(shared, path.join(deep, "media"));
    const res = run("remove", "feat/1-x");
    expect(fs.readFileSync(path.join(shared, "photo.txt"), "utf8")).toBe("the only copy");
    expect(res.stderr).toContain(`unlinked node_modules/.store/${odd}/media`);
    expect(res.status).toBe(0);
    expect(fs.existsSync(tree)).toBe(false);
  });

  it("leaves a link that stays inside the worktree alone, and one to nothing", () => {
    fs.writeFileSync(path.join(repo, ".git", "info", "exclude"), "links/\n");
    fs.mkdirSync(path.join(tree, "links"));
    link(path.join(tree, "app"), path.join(tree, "links", "inside"));
    link(path.join(base, "nowhere"), path.join(tree, "links", "dangling"));
    const res = run("remove", "feat/1-x");
    expect(res.stderr).not.toContain("unlinked");
    expect(res.status).toBe(0);
    expect(fs.existsSync(tree)).toBe(false);
  });

  it("removes a worktree with links that git tracks, inside it and out of it", (t) => {
    try {
      fs.symlinkSync("app", path.join(tree, "inside"), "dir");
    } catch (e) {
      if (e.code !== "EPERM") throw e;
      return t.skip("Windows needs developer mode to make a symlink");
    }
    fs.symlinkSync(shared, path.join(tree, "outside"), "dir");
    inTree("config", "core.symlinks", "true");
    inTree("add", "-A");
    inTree("commit", "-q", "-m", "links");
    const res = run("remove", "feat/1-x");
    expect(res.stderr).not.toContain("unlinked"); // git takes its own symlinks away, and follows none
    expect(res.status).toBe(0);
    expect(fs.existsSync(path.join(shared, "photo.txt"))).toBe(true);
    expect(fs.existsSync(tree)).toBe(false);
  });

  // Only Linux tells a hook which git command set it off. A git that takes no hook from the config runs none whatever the engine does.
  for (const [where, name, scope] of [["the config", "Mine.x", "--local"], ["the config, under a name with an equals sign,", "a=b", "--local"], ["the worktree's own config", "mine", "--worktree"]]) {
    it(`sets off no hook that ${where} names once a link is taken`, { skip: process.platform !== "linux" }, () => {
      fs.symlinkSync(shared, path.join(tree, "outside"));
      inTree("add", "-A");
      inTree("commit", "-q", "-m", "link");
      inTree("config", "extensions.worktreeConfig", "true");
      const log = path.join(base, "hook.log");
      inTree("config", scope, `hook.${name}.event`, "post-index-change");
      inTree("config", scope, `hook.${name}.command`, `tr '\\0' ' ' < /proc/$PPID/cmdline >> '${log}'; :`); // git adds the hook's arguments at the end
      expect(run("remove", "feat/1-x").status).toBe(0);
      const ran = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
      expect(ran).not.toContain("checkout-index");
      expect(ran).not.toContain("--ignore-submodules"); // the status inside `git worktree remove`
    });
  }

  it("names a stuck link also when the tracked files cannot be put back", { skip: process.platform === "win32" || process.getuid() === 0 }, () => {
    fs.writeFileSync(path.join(repo, ".git", "info", "exclude"), "locked/\n");
    const locked = path.join(tree, "locked");
    fs.mkdirSync(locked);
    link(shared, path.join(locked, "media"));
    link(shared, path.join(tree, "a-tracked-one"));
    inTree("add", "a-tracked-one");
    inTree("commit", "-q", "-m", "link");
    fs.writeFileSync(path.join(repo, ".git", "worktrees", "feat-1-x", "index.lock"), "");
    fs.chmodSync(locked, 0o555);
    const res = run("remove", "feat/1-x");
    fs.chmodSync(locked, 0o755);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("could not be put back");
    expect(res.stderr).toContain("locked/media links to a place outside the worktree and could not be unlinked");
  });

  // A folder nobody may write to keeps its entries. Windows has no such mode, and root may write anywhere.
  it("keeps the worktree when a link cannot be taken away, and names those that were", { skip: process.platform === "win32" || process.getuid() === 0 }, () => {
    fs.writeFileSync(path.join(repo, ".git", "info", "exclude"), "locked/\nfirst\n");
    const locked = path.join(tree, "locked");
    fs.mkdirSync(locked);
    link(shared, path.join(locked, "media"));
    link(shared, path.join(tree, "first"));
    link(shared, path.join(tree, "a-tracked-one"));
    inTree("add", "a-tracked-one");
    inTree("commit", "-q", "-m", "link");
    fs.chmodSync(locked, 0o555);
    const res = run("remove", "feat/1-x");
    fs.chmodSync(locked, 0o755);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("unlinked first,");
    expect(res.stderr).toContain("locked/media links to a place outside the worktree and could not be unlinked");
    expect(fs.existsSync(path.join(tree, UPLOADS, ".gitkeep"))).toBe(true);
    expect(run("remove", "feat/1-x").status).toBe(0); // what went the first time does not stand in the way of the second
    expect(fs.existsSync(path.join(shared, "photo.txt"))).toBe(true);
  });
});
