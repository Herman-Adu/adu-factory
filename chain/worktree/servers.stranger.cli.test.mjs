// `dev start` and `dev stop` when an app that is not the worktree's answers on the port. A file of its own, to run beside the
// others: a stop waits ten seconds for a port that stays held.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EXIT_WITH_TEST, freePorts, tempDir } from "../test-fixtures.mjs";
import { afterEach, beforeEach, describe, expect, it } from "../test-kit.mjs";
import { listenersOn, processTable } from "./proc.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");

let base;
let repo;
let one;
const run = (...args) => spawnSync(process.execPath, [ENGINE, ...args], { cwd: repo, encoding: "utf8" });

describe("worktree.mjs dev beside another app on the port", { timeout: 180_000 }, () => {
  beforeEach(() => {
    base = fs.realpathSync(tempDir("servers-cli-"));
    repo = path.join(base, "repo");
    one = path.join(base, "worktrees", "feat-1-x");
    fs.mkdirSync(repo);
    const git = (...a) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
    git("worktree", "add", "-q", "-b", "feat/1-x", one);
  });
  afterEach(() => {
    // A test that failed before its stop must not leave a server running.
    if (fs.existsSync(path.join(one, ".dev-server.json"))) run("dev", "stop", one);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("a server that dies before it has its port is not up because another app answers there", async () => {
    const [port] = await freePorts(1);
    const died = path.join(base, "died");
    const script = path.join(base, "dies.mjs");
    fs.writeFileSync(script, `import fs from "node:fs"; fs.writeFileSync(process.argv[2], ""); process.exit(1);`);
    fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, devServer: { command: ["node", script, died, "{port}"], port }, verify: { steps: ["test"] } }));
    const start = spawn(process.execPath, [ENGINE, "dev", "start", one], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    let said = "";
    for (const out of [start.stdout, start.stderr]) out.on("data", (d) => { said += d; });
    const ended = new Promise((done) => start.once("close", done));
    while (!fs.existsSync(died)) await new Promise((r) => setTimeout(r, 20));
    const other = http.createServer((q, r) => r.end("someone else's"));
    await new Promise((done) => other.listen(port, "127.0.0.1", done));
    try {
      expect(await ended).toBe(3);
      expect(said).toContain(`:${port} is answered by another app`);
      expect(said).toContain(`pid ${process.pid}`);
      expect(said).not.toContain("up: http");
      // It may be a server that the command left behind, so the record stays and a stop names who has the port.
      expect(fs.existsSync(path.join(one, ".dev-server.json"))).toBe(true);
      const stop = run("dev", "stop", one);
      expect(stop.stderr).toContain(`:${port} still held by pid ${process.pid}`);
    } finally {
      other.closeAllConnections();
      other.close();
    }
  });

  /** An app of nobody here, in a process of its own: this one is the parent of engine commands that name the worktree. */
  const stranger = async (port) => {
    const child = spawn(process.execPath, ["-e", `require("http").createServer((q, r) => r.end("someone else's")).listen(${port}, "127.0.0.1", () => console.log("up"));${EXIT_WITH_TEST}`], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((done, failed) => { child.stdout.once("data", done); child.once("exit", () => failed(new Error("the stranger did not start"))); });
    return child;
  };
  /** A `devServer` that serves on every address of the port it is given. */
  function configureOne(port) {
    const script = path.join(base, "one.mjs");
    fs.writeFileSync(script, `import http from "node:http"; http.createServer((q, r) => r.end("ok")).listen(Number(process.argv[2]), "::");${EXIT_WITH_TEST}`);
    fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, devServer: { command: ["node", script, "{port}"], port }, verify: { steps: ["test"] } }));
  }

  it("a stop is done once its own server, whose launcher died, is gone, also when a stranger has the port on another address", { skip: process.platform !== "win32" && "only Windows lets both listen" }, async () => {
    const [port] = await freePorts(1);
    configureOne(port);
    const file = path.join(repo, "worktree.config.json");
    fs.writeFileSync(path.join(base, "launch.mjs"), `import { spawn } from "node:child_process"; spawn(process.execPath, process.argv.slice(2), { stdio: "inherit", detached: true }); setInterval(() => {}, 1000);${EXIT_WITH_TEST}`);
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    cfg.devServer.command.splice(1, 0, path.join(base, "launch.mjs"));
    fs.writeFileSync(file, JSON.stringify(cfg));
    expect(run("dev", "start", one).status).toBe(0);
    const { ppid } = processTable().get(listenersOn(port)[0]);
    const { pid } = JSON.parse(fs.readFileSync(path.join(one, ".dev-server.json"), "utf8")).servers[0];
    for (const p of new Set([ppid, pid])) process.kill(p, "SIGKILL");
    const other = await stranger(port);
    try {
      const stop = run("dev", "stop", one);
      expect(stop.stderr).toContain(`:${port} still held by pid ${other.pid}, not this worktree's, left running`);
      expect(stop.status).toBe(0);
    } finally {
      other.kill();
    }
  });

  it("a stop fails when the port goes from a server it ended to another process of the worktree", async () => {
    const [port] = await freePorts(1);
    configureOne(port);
    // A supervisor started by hand: its command line names the worktree, its child has the port, and it takes over when that ends.
    const script = path.join(one, "supervise.mjs");
    fs.writeFileSync(script, `import { spawn } from "node:child_process"; import net from "node:net";
const child = spawn(process.execPath, ["-e", \`require("net").createServer().listen(${port}, "::", () => console.log("up"));${EXIT_WITH_TEST}\`], { stdio: ["ignore", "pipe", "inherit"] });
const take = () => { const s = net.createServer(); s.once("error", () => setImmediate(take)); s.listen(${port}, "::"); };
child.stdout.once("data", () => { console.log("up"); take(); });${EXIT_WITH_TEST}`);
    const supervisor = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((done) => supervisor.stdout.once("data", done));
    try {
      const stop = run("dev", "stop", one);
      expect(stop.stderr).toContain(`:${port} still held by pid ${supervisor.pid}, another process of this worktree`);
      expect(stop.status).toBe(1);
      const [left] = JSON.parse(fs.readFileSync(path.join(one, ".dev-server.json"), "utf8")).servers;
      expect(left.pid).toBe(supervisor.pid);
      expect(typeof left.startedAt).toBe("number");
    } finally {
      supervisor.kill();
    }
  });

  it("a start keeps a live server on record when its start time cannot be matched", async () => {
    const [port] = await freePorts(1);
    configureOne(port);
    expect(run("dev", "start", one).status).toBe(0);
    const file = path.join(one, ".dev-server.json");
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    // The clock was set since: what the system says of the start is minutes away from what was recorded.
    for (const s of record.servers) s.startedAt -= 120_000;
    fs.writeFileSync(file, JSON.stringify(record));
    expect(run("dev", "start", one).stdout).toBe(`up: http://localhost:${port} (already running for this worktree)\n`);
    for (const s of record.servers) s.startedAt += 120_000; // so that the stop after the test knows it
    fs.writeFileSync(file, JSON.stringify(record));
  });

  it("a start does not take a recorded pid that now belongs to another process for its own server", async () => {
    const [port] = await freePorts(1);
    configureOne(port);
    const other = await stranger(port);
    fs.writeFileSync(path.join(one, ".dev-server.json"), JSON.stringify({ servers: [{ name: null, port, pid: other.pid, startedAt: 0 }] }));
    try {
      const start = spawn(process.execPath, [ENGINE, "dev", "start", one], { cwd: repo, stdio: ["ignore", "pipe", "ignore"] });
      let said = "";
      start.stdout.on("data", (d) => { said += d; });
      expect(await new Promise((done) => start.once("close", done))).toBe(0);
      expect(said).not.toContain("already running");
      expect(said).not.toContain(`localhost:${port}\n`);
    } finally {
      other.kill();
    }
  });
});
