// Several dev servers behind one command, through the CLI, on real git and real processes.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EXIT_WITH_TEST, freePorts, tempDir } from "../test-fixtures.mjs";
import { afterEach, beforeEach, describe, expect, it } from "../test-kit.mjs";
import { descendantsOf, listenersOn, processTable } from "./proc.mjs";
import { waitHealthy } from "./servers.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");

let base;
let repo;
let one;
let two;
const run = (...args) => spawnSync(process.execPath, [ENGINE, ...args], { cwd: repo, encoding: "utf8" });
const answers = (port, route = "/") => fetch(`http://localhost:${port}${route}`).then((r) => r.status, () => 0);

/** One command that serves two ports: the first answers 200 on /, the second 204 on /_health and 404 elsewhere. */
function configure(web, api, args) {
  const script = path.join(base, "both.mjs");
  fs.writeFileSync(script, `import http from "node:http";
const [web, api] = process.argv.slice(2).map(Number);
http.createServer((q, r) => r.end("ok")).listen(web);
http.createServer((q, r) => { r.statusCode = q.url === "/_health" ? 204 : 404; r.end(); }).listen(api);${EXIT_WITH_TEST}`);
  const devServers = {
    command: ["node", script, ...args],
    services: [{ name: "web", port: web }, { name: "api", port: api, health: "/_health", expect: 204 }],
  };
  fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, devServers, verify: { steps: ["test"] } }));
}

describe("worktree.mjs dev with several servers", { timeout: 180_000 }, () => {
  beforeEach(() => {
    base = fs.realpathSync(tempDir("servers-cli-"));
    repo = path.join(base, "repo");
    one = path.join(base, "worktrees", "feat-1-x");
    two = path.join(base, "worktrees", "feat-2-y");
    fs.mkdirSync(repo);
    const git = (...a) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(repo, "a.txt"), "a");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
    git("worktree", "add", "-q", "-b", "feat/1-x", one);
    git("worktree", "add", "-q", "-b", "feat/2-y", two);
  });
  afterEach(() => {
    // A test that failed before its stop must not leave a server running.
    for (const tree of [one, two]) if (fs.existsSync(path.join(tree, ".dev-server.json"))) run("dev", "stop", tree);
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

  it("starts both, says where each is, finds them on a second start, and stops both", async () => {
    const [web, api] = await freePorts(2);
    configure(web, api, [String(web), String(api)]);
    const up = run("dev", "start", one);
    expect(up.status).toBe(0);
    expect(up.stdout).toContain(`up: web http://localhost:${web}`);
    expect(up.stdout).toContain(`up: api http://localhost:${api}`);
    expect(await answers(api, "/_health")).toBe(204);

    const again = run("dev", "start", one);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("already running");

    const stop = run("dev", "stop", one);
    expect(stop.status).toBe(0);
    expect(stop.stderr).toContain(`:${web} is free`);
    expect(stop.stderr).toContain(`:${api} is free`);
    expect([await answers(web), await answers(api)]).toEqual([0, 0]);
    expect(run("port").stdout).toBe(`port ${web} is free\nport ${api} is free\n`);
  });

  it("gives each worktree its own ports where the command takes them, and removal stops only its own", async () => {
    const [web, api] = await freePorts(2);
    configure(web, api, ["{port:web}", "{port:api}"]);
    expect(run("dev", "start", one).stdout).toContain(`up: web http://localhost:${web}`);
    const second = run("dev", "start", two);
    expect(second.status).toBe(0);
    const ports = [...second.stdout.matchAll(/localhost:(\d+)/g)].map((m) => Number(m[1]));
    expect(ports.length).toBe(2);
    expect(ports.some((p) => p === web || p === api)).toBe(false);

    const removed = run("remove", "feat/2-y");
    expect(removed.status).toBe(0);
    expect(fs.existsSync(two)).toBe(false);
    expect([await answers(ports[0]), await answers(ports[1], "/_health")]).toEqual([0, 0]);
    expect([await answers(web), await answers(api, "/_health")]).toEqual([200, 204]);
  });

  it("refuses a clash on a fixed port by the service's name and the worktree that holds it, and starts nothing", async () => {
    const [web, api, other] = await freePorts(3);
    configure(web, api, [String(web), String(api)]);
    expect(run("dev", "start", one).status).toBe(0);
    configure(other, api, [String(other), String(api)]);
    const res = run("dev", "start", two);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain(`port ${api} (api) is in use`);
    expect(res.stderr.replaceAll("\\", "/")).toContain(one.replaceAll("\\", "/"));
    expect(await answers(other)).toBe(0);
    expect(fs.existsSync(path.join(two, ".dev-server.json"))).toBe(false);
  });

  it("a server whose launcher died is found again: by a start, and by a removal", async () => {
    const [web, api] = await freePorts(2);
    configure(web, api, ["{port:web}", "{port:api}"]);
    // The launcher starts the servers as a child that outlives it (Windows ends one that is not detached), and nothing on the command line names the worktree.
    const file = path.join(repo, "worktree.config.json");
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(path.join(base, "launch.mjs"), `import { spawn } from "node:child_process"; spawn(process.execPath, process.argv.slice(2), { stdio: "inherit", detached: true }); setInterval(() => {}, 1000);${EXIT_WITH_TEST}`);
    cfg.devServers.command = ["node", path.join(base, "launch.mjs"), ...cfg.devServers.command.slice(1)];
    fs.writeFileSync(file, JSON.stringify(cfg));
    const orphan = () => {
      const { ppid } = processTable().get(listenersOn(web)[0]);
      const { pid } = JSON.parse(fs.readFileSync(path.join(one, ".dev-server.json"), "utf8")).servers[0];
      for (const p of new Set([ppid, pid])) process.kill(p, "SIGKILL");
    };

    expect(run("dev", "start", one).status).toBe(0);
    orphan();
    expect(await answers(web)).toBe(200);
    expect(run("dev", "start", one).stdout).toContain(`up: web http://localhost:${web}`);
    orphan();
    expect(run("remove", "feat/1-x").status).toBe(0);
    expect([await answers(web), await answers(api)]).toEqual([0, 0]);
  });

  // Two signs of a window. A program that finds no console opens one of its own, and its `conhost` is then its child; and a
  // process here has a visible window. The second alone would miss one that Windows Terminal shows, which is not the program's.
  it("opens no window for a server", { skip: process.platform !== "win32" }, async () => {
    const [web, api] = await freePorts(2);
    configure(web, api, [String(web), String(api)]);
    expect(run("dev", "start", one).status).toBe(0);
    const [server] = listenersOn(web);
    const table = processTable();
    expect(table.has(server)).toBe(true);
    expect([...table.values()].filter((p) => p.ppid === server).map((p) => p.cmd)).toEqual([]);
    const withWindow = execFileSync("powershell", ["-NoProfile", "-Command", "Get-Process | Where-Object MainWindowHandle -ne 0 | ForEach-Object Id"], { encoding: "utf8" }).split(/\s+/).map(Number);
    // What starts it names no checkout, or a stop in that one would take this server for its own.
    const { pid } = JSON.parse(fs.readFileSync(path.join(one, ".dev-server.json"), "utf8")).servers[0];
    expect(descendantsOf(pid, table).filter((p) => withWindow.includes(p))).toEqual([]);
    expect(table.get(pid).cmd).toContain(path.join(base, "both.mjs"));
    expect(table.get(pid).cmd).not.toContain(path.dirname(ENGINE));
  });

  it("{port} alone is enough for one service, also with --port and in a devServer", async () => {
    const [port, other] = await freePorts(2);
    const script = path.join(base, "one.mjs");
    fs.writeFileSync(script, `import http from "node:http"; http.createServer((q, r) => r.end("ok")).listen(Number(process.argv[2]));${EXIT_WITH_TEST}`);
    const command = ["node", script, "{port}"];
    const write = (over) => fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, ...over, verify: { steps: ["test"] } }));
    write({ devServers: { command, services: [{ name: "web", port }] } });
    expect(run("dev", "start", one, "--port", String(other)).stdout).toContain(`up: web http://localhost:${other}`);
    expect(run("dev", "stop", one).status).toBe(0);
    write({ devServer: { command, port } });
    expect(run("dev", "start", one).stdout).toContain(`up: http://localhost:${port}`);
    const second = run("dev", "start", two);
    expect(second.status).toBe(0);
    expect(second.stdout).not.toContain(`:${port}\n`);
  });

  it("refuses --port, which can move only one server", async () => {
    const [web, api] = await freePorts(2);
    configure(web, api, ["{port:web}", "{port:api}"]);
    const res = run("dev", "start", one, "--port", "4000");
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("--port moves one server");
  });

  it("a config with no server says so", () => {
    fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] } }));
    const res = run("dev", "start", one);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("no devServer or devServers");
  });
});

describe("waitHealthy", () => {
  it("names the service that never answers, and not the one that did", async () => {
    const down = await waitHealthy([{ name: "web", port: 1 }, { name: "api", port: 2 }], { probe: async (port) => port === 1, tries: 3, sleep: async () => {} });
    expect(down.map((s) => s.name)).toEqual(["api"]);
  });

  it("waits for a service that is late", async () => {
    let asked = 0;
    expect(await waitHealthy([{ name: "web", port: 1 }], { probe: async () => (asked += 1) === 3, tries: 3, sleep: async () => {} })).toEqual([]);
  });
});
