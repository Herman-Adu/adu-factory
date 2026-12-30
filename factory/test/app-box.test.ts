// The app a page review looks at: started in a stand-in sandbox by the real engine, with real processes and real ports.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import { EXIT_WITH_TEST, freePorts, tempDir } from "../../chain/test-fixtures.mjs";
import { sandboxApp } from "../src/app-box.ts";
import { fakeSbx } from "./fake-sbx.ts";

const config = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../config.json"), "utf8"));

describe("sandboxApp", { timeout: 120_000 }, () => {
  const undo: (() => void)[] = [];
  afterEach(() => { for (const f of undo.splice(0).reverse()) f(); });
  const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "ignore" });
  const get = (url: string) => fetch(url).then((r) => r.text(), () => null);

  /** A main checkout with this worktree.config.json, its job's worktree, and the runner. */
  function repo(chain: Record<string, unknown>, onBranch: Record<string, string> = {}) {
    const dir = fs.realpathSync.native(tempDir("page-app-"));
    const root = path.join(dir, "repo");
    const wt = path.join(dir, "wt");
    git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(dir, "clone", "-q", "origin.git", "repo");
    git(root, "checkout", "-q", "-B", "main");
    fs.mkdirSync(path.join(root, "factory"));
    fs.writeFileSync(path.join(root, "factory/config.json"), JSON.stringify(config));
    fs.writeFileSync(path.join(root, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] }, ...chain }));
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "init");
    git(root, "push", "-q", "origin", "main");
    git(root, "worktree", "add", "-q", "-b", "feat/7-x", wt);
    for (const [file, text] of Object.entries(onBranch)) fs.writeFileSync(path.join(wt, file), text);
    if (Object.keys(onBranch).length > 0) { git(wt, "add", "."); git(wt, "commit", "-q", "-m", "x"); }
    const log = path.join(dir, "app.log");
    const sbx = fakeSbx();
    let prepared = 0;
    const app = sandboxApp(sbx, root, 7, () => { prepared++; });
    undo.push(() => app.stop(log));
    return { wt, log, app, sbx, prepared: () => prepared, start: (changed: string[] = ["web/page.tsx"]) => app.start({ path: wt, branch: "feat/7-x", base: "main" }, changed, log), printed: () => fs.readFileSync(log, "utf8") };
  }
  const script = (name: string, body: string) => { const f = path.join(fs.realpathSync.native(tempDir("page-scripts-")), name); fs.writeFileSync(f, body); return f; };
  const serves = (what: string) => script("s.mjs", `import http from "node:http"; console.log("listening"); http.createServer((q, r) => r.end(${what})).listen(Number(process.argv[2]));${EXIT_WITH_TEST}`);
  const environment = (body: string) => {
    const file = script("env.mjs", body);
    return { environment: { start: ["node", file, "start"], stop: ["node", file, "stop"], status: ["node", file, "status"] } };
  };

  it("starts it in the sandbox, says where it is here, and removes it all with its log kept and the worktree untouched", async () => {
    const [port] = (await freePorts(1)) as [number];
    const r = repo({ devServer: { command: ["node", serves("process.cwd()"), "{port}"], port } });
    const app = await r.start();
    assert.ok(app.kind === "up" && app.services.length === 1, JSON.stringify(app));
    const url = app.services[0]?.url ?? "";
    assert.match(url, /^http:\/\/localhost:\d+$/);
    assert.equal(r.prepared(), 1);
    assert.match((await get(url)) ?? "", /fake-sandbox-.*workspace$/, "it serves the sandbox's copy, not the worktree");
    r.app.stop(r.log);
    assert.equal(await get(url), null);
    assert.deepEqual(r.sbx.names(), []);
    assert.match(r.printed(), /listening/);
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: r.wt, encoding: "utf8" }), "");
  });

  it("runs it with the main checkout's commands, whatever the branch says they are", async () => {
    const [port] = (await freePorts(1)) as [number];
    const theirs = JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] }, devServer: { command: ["node", serves('"theirs"'), "{port}"], port } });
    const r = repo({ devServer: { command: ["node", serves('"ours"'), "{port}"], port } }, { "worktree.config.json": theirs });
    const app = await r.start();
    assert.equal(app.kind === "up" ? await get(app.services[0]?.url ?? "") : app.kind, "ours");
  });

  it("an environment that is not healthy is down, with what it and the servers printed, once", async () => {
    const r = repo(environment(`import fs from "node:fs"; const cmd = process.argv[2];
if (cmd === "start") { console.log("migration failed"); fs.writeFileSync("up", ""); fs.writeFileSync(".dev-server.log", "printed by a server\\n"); }
if (cmd === "status") console.log(JSON.stringify({ up: fs.existsSync("up"), services: [{ name: "web", url: "http://localhost:1", health: "unhealthy" }] }));`));
    assert.deepEqual(await r.start(), { kind: "down", log: r.log });
    assert.match(r.printed(), /migration failed/);
    r.app.stop(r.log);
    assert.equal(r.printed().split("printed by a server").length, 2, "read for the reviewer while it was up, and not added again by the stop");
  });

  it("an environment whose start fails is down, and so is a repo whose setup fails: the branch may have broken it", async () => {
    const broken = repo(environment(`const cmd = process.argv[2];
if (cmd === "start") { console.log("build failed: web/Dockerfile"); process.exit(1); }
if (cmd === "status") console.log(JSON.stringify({ up: false, services: [] }));`));
    assert.deepEqual(await broken.start(), { kind: "down", log: broken.log });
    assert.match(broken.printed(), /build failed: web\/Dockerfile/);
    const setup = repo({ postSetup: [["node", script("setup.mjs", `console.error("lockfile is out of date"); process.exit(1);`)]], devServer: { command: ["node", "-e", "0"], port: 3000 } });
    assert.deepEqual(await setup.start(), { kind: "down", log: setup.log });
    assert.match(setup.printed(), /lockfile is out of date/);
  });

  it("throws, with no sandbox left, when nothing could be started or read: a reviewer could not judge that", async () => {
    const unreadable = repo(environment(`if (process.argv[2] !== "stop") { console.error("no container engine"); process.exit(1); }`));
    await assert.rejects(unreadable.start(), /environment\.start/);
    assert.deepEqual(unreadable.sbx.names(), []);
    const { createServer } = await import("node:http");
    const other = createServer((_q, res) => res.end("someone else's app"));
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    undo.push(() => { other.close(); });
    const { port } = other.address() as { port: number };
    const taken = repo({ devServer: { command: ["node", "-e", "0"], port } });
    await assert.rejects(taken.start(), new RegExp(`port ${port} is in use`));
    assert.deepEqual(taken.sbx.names(), []);
  });

  it("throws when there is no safe sandbox to be had, and starts nothing on this machine", async () => {
    const [port] = (await freePorts(1)) as [number];
    const r = repo({ devServer: { command: ["node", serves('"here"'), "{port}"], port } });
    r.sbx.settings["browser.enabled"] = true;
    await assert.rejects(r.start(), /browser\.enabled/);
    assert.equal(await get(`http://localhost:${port}`), null);
  });

  it("gives the environment's web addresses as they are reached here, path and all, and leaves out what is not a web page", async () => {
    const [port] = (await freePorts(1)) as [number];
    const server = serves("q.url");
    const r = repo(environment(`import fs from "node:fs"; import path from "node:path"; import { spawn } from "node:child_process"; const cmd = process.argv[2];
if (cmd === "start") { spawn(process.execPath, [${JSON.stringify(server)}, "${port}"], { detached: true, stdio: "ignore", cwd: path.dirname(process.execPath) }).unref(); fs.writeFileSync("up", ""); await new Promise((r) => setTimeout(r, 1000)); }
if (cmd === "status") console.log(JSON.stringify({ up: fs.existsSync("up"), services: [{ name: "web", url: "http://localhost:${port}/en?x=1", health: "healthy" }, { name: "db", url: "postgres://localhost:5432", health: "healthy" }, { name: "worker", url: null, health: "none" }] }));`));
    const app = await r.start();
    assert.ok(app.kind === "up" && app.services.length === 1, JSON.stringify(app));
    assert.equal(app.services[0]?.name, "web");
    assert.equal(await get(app.services[0]?.url ?? ""), "/en?x=1");
  });

  it("with dev servers too, starts the environment only for a branch that changes how it is built or run", async () => {
    const [port] = (await freePorts(1)) as [number];
    const both = () => {
      const stack = environment(`const cmd = process.argv[2];
if (cmd === "start") console.log("building images");
if (cmd === "status") console.log(JSON.stringify({ up: true, services: [{ name: "db", url: null, health: "healthy" }] }));`).environment;
      return repo({ environment: { ...stack, paths: ["docker/**"] }, devServer: { command: ["node", serves('"the page"'), "{port}"], port } });
    };
    const page = both();
    const app = await page.start(["web/page.tsx"]);
    assert.equal(app.kind === "up" ? await get(app.services[0]?.url ?? "") : app.kind, "the page");
    assert.doesNotMatch(page.printed(), /building images/);
    page.app.stop(page.log);

    const containers = both();
    assert.equal((await containers.start(["web/page.tsx", "docker/web.Dockerfile"])).kind, "up");
    assert.match(containers.printed(), /building images/);
  });

  it("refuses an environment that gives an address of its own: from here only the sandbox's localhost can be reached", async () => {
    const r = repo(environment(`import fs from "node:fs"; const cmd = process.argv[2];
if (cmd === "start") fs.writeFileSync("up", "");
if (cmd === "status") console.log(JSON.stringify({ up: fs.existsSync("up"), services: [{ name: "web", url: "https://wt7.test", health: "healthy" }] }));`));
    await assert.rejects(r.start(), /https:\/\/wt7\.test.*localhost/);
    assert.deepEqual(r.sbx.names(), []);
  });

  it("a stop that cannot remove the sandbox throws and names it, and a start that failed still says why first", async () => {
    const [port] = (await freePorts(1)) as [number];
    const r = repo({ devServer: { command: ["node", serves('"x"'), "{port}"], port } });
    assert.equal((await r.start()).kind, "up");
    r.sbx.broken = (command) => command.startsWith("rm ");
    assert.throws(() => r.app.stop(r.log), /factory-7-app-\w+ is still there.*sbx rm --force/);
    r.sbx.broken = () => false;
    r.sbx.run(["rm", "--force", r.sbx.names()[0] as string]);

    const unreadable = repo(environment(`if (process.argv[2] !== "stop") { console.error("no container engine"); process.exit(1); }`));
    unreadable.sbx.broken = (command) => command.startsWith("rm ");
    await assert.rejects(unreadable.start(), /environment\.start[\s\S]*and then: .*is still there/);
  });

  it("a repo that starts no app needs no browser, no sandbox, and has nothing to stop", async () => {
    const r = repo({});
    assert.deepEqual(await r.start(), { kind: "none" });
    assert.deepEqual([r.prepared(), r.sbx.calls], [0, []]);
  });
});
