// What a page-viewing reviewer is given and must bring back, and the app it looks at, on the real engine with real
// processes. No model and no browser: the live run is factory/live/review.live.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import { EXIT_WITH_TEST, freePorts, tempDir } from "../../chain/test-fixtures.mjs";
import { VIEWPORTS, appLines, pageProblem, readScreenshots, renderPage, type App, type PageLook } from "../src/page.ts";
import { browserConfig, engineApp } from "../src/page-run.ts";
import { png } from "./png.ts";

const look = (over: Partial<PageLook> = {}): PageLook => ({ outcome: "viewed", saw: "The badge sits beside the title.", screenshots: ["d.png", "p.png"], ...over });
const taken = [{ file: "d.png", width: 1280, height: 800 }, { file: "p.png", width: 390, height: 844 }];

describe("what counts as a look at the page", () => {
  it("reads the size of each PNG from the file, whatever it is called, and leaves out what is not one", () => {
    const dir = tempDir("page-shots-");
    fs.writeFileSync(path.join(dir, "p.png"), png(390, 844));
    fs.writeFileSync(path.join(dir, "d"), png(1280, 800));
    fs.writeFileSync(path.join(dir, "fake.png"), "not a picture, only named like one");
    fs.mkdirSync(path.join(dir, "folder.png"));
    assert.deepEqual(readScreenshots(dir), [{ file: "d", width: 1280, height: 800 }, { file: "p.png", width: 390, height: 844 }]);
  });
  it("takes a look with a desktop and a phone screenshot", () => assert.equal(pageProblem(look(), taken), null));
  it("refuses one that names a screenshot nobody took, or lacks a width", () => {
    assert.match(pageProblem(look({ screenshots: ["d.png", "p.png", "x.png"] }), taken) ?? "", /not taken: x\.png/);
    assert.match(pageProblem(look({ screenshots: ["d.png"] }), taken) ?? "", /phone width, 390 px/);
    assert.match(pageProblem(look({ screenshots: ["p.png"] }), taken) ?? "", /desktop width, 1280 px/);
    assert.match(pageProblem(look({ screenshots: [] }), taken) ?? "", /desktop width/);
  });
  it("takes a change that is on no page, and refuses a browser that failed: that one is run again", () => {
    assert.equal(pageProblem(look({ outcome: "not-on-a-page", screenshots: [] }), []), null);
    assert.match(pageProblem(look({ outcome: "could-not-view", saw: "timed out", screenshots: [] }), []) ?? "", /could not look at it: timed out/);
    // Whether that sinks the review depends on its verdict: see review.test.ts.
  });
});

describe("what the prompt and the review say of the page", () => {
  const up: App = { kind: "up", services: [{ name: "web", url: "http://localhost:3010" }, { name: null, url: "http://localhost:3011" }] };
  it("names the addresses, both sizes and the folder", () => {
    const text = appLines(up, "/j/round-1/page-ui").join("\n");
    for (const part of ["- web: http://localhost:3010\n", "- http://localhost:3011\n", "1280x800", "390x844", "/j/round-1/page-ui"]) assert.ok(text.includes(part), `${part} in ${text}`);
  });
  it("says there is no browser when no app is up, and hands over what a failed one printed", () => {
    assert.match(appLines({ kind: "none" }, "/x").join("\n"), /starts no app.*no browser.*from the diff/);
    assert.match(appLines({ kind: "down", log: "/j/app.log" }, "/x").join("\n"), /did not come up[\s\S]*as data: \/j\/app\.log/);
  });
  it("the review names each screenshot by its path and size, or says that it rests on the diff and why", () => {
    assert.deepEqual(renderPage(up, look(), taken, "page-ui"), ["The badge sits beside the title.", "", "- page-ui/d.png (1280x800)", "- page-ui/p.png (390x844)"]);
    for (const lines of [
      renderPage(up, look({ outcome: "could-not-view", saw: "It died.", screenshots: [] }), taken, "page-ui"),
      renderPage(up, look({ outcome: "not-on-a-page", saw: "It is a build script." }), [], "page-ui"),
      renderPage({ kind: "none" }, undefined, [], "page-ui"),
      renderPage({ kind: "down", log: "/j/app.log" }, undefined, [], "page-ui"),
    ]) assert.match(lines.join("\n"), /^Not looked at: [\s\S]*Reviewed from the diff\.$/);
  });
  it("a review that could not see the page still names the screenshots it did take, and only those", () => {
    const lines = renderPage(up, look({ outcome: "could-not-view", saw: "/jobs killed the server.", screenshots: ["d.png", "x.png"] }), taken, "page-ui");
    assert.deepEqual(lines, ["Not looked at: /jobs killed the server.", "Reviewed from the diff.", "", "- page-ui/d.png (1280x800)"]);
  });
  it("the browser may reach the origins of the app and works in the screenshots folder", () => {
    const app: App = { kind: "up", services: [{ name: "web", url: "http://localhost:3010/en?x=1" }, { name: "cms", url: "https://cms.test/admin" }, { name: "b", url: "http://localhost:3010" }] };
    const { page } = (browserConfig("/j/round-1/page-ui", app) as { mcpServers: Record<string, { args: string[]; env: Record<string, string> }> }).mcpServers;
    assert.equal(page?.env["PLAYWRIGHT_MCP_ALLOWED_ORIGINS"], "http://localhost:3010;https://cms.test");
    assert.ok(fs.existsSync(page?.args[0] ?? ""), "the wrapper is where the config says");
    assert.equal(page?.args[1], "/j/round-1/page-ui");
  });
  it("the two sizes differ in width, which is what tells them apart", () => assert.notEqual(VIEWPORTS.desktop.width, VIEWPORTS.phone.width));
});

describe("engineApp: the app of a worktree, on the real engine", { timeout: 120_000 }, () => {
  const undo: Array<() => void> = [];
  afterEach(() => { for (const f of undo.splice(0).reverse()) f(); });
  const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "ignore" });
  const answers = (port: number) => fetch(`http://localhost:${port}/`).then((r) => r.text(), () => null);

  function repo(config: Record<string, unknown>) {
    const dir = fs.realpathSync(tempDir("page-app-"));
    const root = path.join(dir, "repo");
    const wt = path.join(dir, "worktrees", "feat-7-x");
    fs.mkdirSync(root);
    git(root, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(root, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] }, ...config }));
    git(root, "add", ".");
    git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
    git(root, "worktree", "add", "-q", "-b", "feat/7-x", wt);
    const log = path.join(dir, "app.log");
    let prepared = 0;
    const app = engineApp(root, () => { prepared++; });
    undo.push(() => app.stop(wt, log));
    return { dir, root, wt, log, app, prepared: () => prepared };
  }
  const script = (dir: string, name: string, body: string) => { const f = path.join(dir, name); fs.writeFileSync(f, body); return f; };
  const scripts = () => fs.realpathSync(tempDir("page-scripts-"));

  it("starts it on the job's own port, says where it is, and stops it with its log kept and the worktree clean", async () => {
    const [port] = (await freePorts(1)) as [number];
    const server = script(scripts(), "s.mjs", `import http from "node:http"; console.log("listening"); http.createServer((q, r) => r.end(process.cwd())).listen(Number(process.argv[2]));${EXIT_WITH_TEST}`);
    const r = repo({ devServer: { command: ["node", server, "{port}"], port } });
    assert.deepEqual(r.app.start(r.wt, r.log), { kind: "up", services: [{ name: null, url: `http://localhost:${port}` }] });
    assert.equal(r.prepared(), 1);
    assert.equal(fs.realpathSync((await answers(port)) ?? ""), r.wt, "it serves the worktree, not the main checkout");
    r.app.stop(r.wt, r.log);
    assert.equal(await answers(port), null);
    assert.match(fs.readFileSync(r.log, "utf8"), /listening/);
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: r.wt, encoding: "utf8" }), "");
  });

  it("a server that starts and is not healthy is down, with what it printed, and is still stopped", async () => {
    const [port] = (await freePorts(1)) as [number];
    const env = script(scripts(), "env.mjs", `import fs from "node:fs"; const f = "../env-up"; const cmd = process.argv[2];
if (cmd === "start") { console.log("migration failed"); fs.writeFileSync(f, ""); fs.writeFileSync(".dev-server.log", "printed by a server\\n"); }
if (cmd === "stop") fs.rmSync(f, { force: true });
if (cmd === "status") console.log(JSON.stringify({ up: fs.existsSync(f), services: [{ name: "web", url: "http://localhost:${port}", health: "unhealthy" }] }));`);
    const r = repo({ environment: { start: ["node", env, "start"], stop: ["node", env, "stop"], status: ["node", env, "status"] } });
    const flag = path.join(r.wt, "../env-up");
    assert.deepEqual(r.app.start(r.wt, r.log), { kind: "down", log: r.log });
    assert.match(fs.readFileSync(r.log, "utf8"), /migration failed/);
    assert.ok(fs.existsSync(flag));
    r.app.stop(r.wt, r.log);
    assert.ok(!fs.existsSync(flag), "the environment was stopped");
    assert.equal(fs.readFileSync(r.log, "utf8").split("printed by a server").length, 2, "read for the reviewer while it was up, and not added again by the stop");
  });

  /** An environment that is up in the worktrees it was started in, and in the main checkout when `everywhere`. */
  const stack = (everywhere: boolean) => {
    const env = script(scripts(), "env.mjs", `import fs from "node:fs"; const cmd = process.argv[2]; const f = process.cwd().replace(/[\\\\/]$/, "") + ".up";
if (cmd === "start") fs.writeFileSync(f, "");
if (cmd === "stop") fs.rmSync(f, { force: true });
if (cmd === "status") console.log(JSON.stringify({ up: ${everywhere} || fs.existsSync(f), services: [{ name: "web", url: "https://wt7.test", health: "healthy" }, { name: "db", url: "postgres://localhost:5432", health: "healthy" }, { name: "worker", url: null, health: "none" }] }));`);
    return repo({ environment: { start: ["node", env, "start"], stop: ["node", env, "stop"], status: ["node", env, "status"] } });
  };
  it("an environment whose start fails is down, for a reviewer to judge: the branch may have broken it", () => {
    const env = script(scripts(), "env.mjs", `const cmd = process.argv[2];
if (cmd === "start") { console.log("build failed: web/Dockerfile"); process.exit(1); }
if (cmd === "status") console.log(JSON.stringify({ up: false, services: [] }));`);
    const r = repo({ environment: { start: ["node", env, "start"], stop: ["node", env, "stop"], status: ["node", env, "status"] } });
    assert.deepEqual(r.app.start(r.wt, r.log), { kind: "down", log: r.log });
    assert.match(fs.readFileSync(r.log, "utf8"), /build failed: web\/Dockerfile/);
  });

  it("an environment that cannot be read either throws: with no container engine there is nothing to judge", () => {
    const env = script(scripts(), "env.mjs", `if (process.argv[2] !== "stop") { console.error("no container engine"); process.exit(1); }`);
    const r = repo({ environment: { start: ["node", env, "start"], stop: ["node", env, "stop"], status: ["node", env, "status"] } });
    assert.throws(() => r.app.start(r.wt, r.log), /environment\.start/);
  });

  it("a stop throws when something still has the port, also when it is not known to be the worktree's", async () => {
    const { createServer } = await import("node:http");
    const other = createServer((_q, res) => res.end("a server nobody can place"));
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    undo.push(() => { other.close(); });
    const { port } = other.address() as { port: number };
    const r = repo({ devServer: { command: ["node", "-e", "0"], port } });
    fs.writeFileSync(path.join(r.wt, ".dev-server.json"), JSON.stringify({ servers: [{ name: null, port, pid: 2 ** 22 + 1, startedAt: 0 }] }));
    const record = path.join(r.wt, ".dev-server.json");
    const kept = fs.readFileSync(record);
    assert.throws(() => r.app.stop(r.wt, r.log), new RegExp(`:${port} still held by pid ${process.pid}`));

    // Without the tool that lists who listens (netstat, lsof), nobody can be named, and the port is held all the same.
    fs.writeFileSync(record, kept);
    const PATH = process.env["PATH"];
    const git = execFileSync(process.platform === "win32" ? "where" : "which", ["git"], { encoding: "utf8" }).split(/\r?\n/)[0] as string;
    let only = path.dirname(git);
    if (process.platform !== "win32") {
      only = tempDir("page-no-lsof-"); // lsof can sit beside git
      fs.symlinkSync(git, path.join(only, "git"));
    }
    process.env["PATH"] = only;
    try { assert.throws(() => r.app.stop(r.wt, r.log), new RegExp(`:${port} still held, and who holds it could not be read`)); } finally { process.env["PATH"] = PATH; }
  });

  it("an environment that is up gives the addresses it reports, and leaves out what is not a web page", () => {
    const r = stack(false);
    assert.deepEqual(r.app.start(r.wt, r.log), { kind: "up", services: [{ name: "web", url: "https://wt7.test" }] });
  });

  it("throws when another worktree's environment has the address: the page could be that one's", () => {
    const r = stack(true);
    assert.throws(() => r.app.start(r.wt, r.log), /web is at https:\/\/wt7\.test, and so is the environment of worktree/);
  });

  it("throws when nothing could be started, naming why: a reviewer could not judge that", async () => {
    const { createServer } = await import("node:http");
    const other = createServer((_q, res) => res.end("someone else's app"));
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    undo.push(() => { other.close(); });
    const { port } = other.address() as { port: number };
    const r = repo({ devServer: { command: ["node", "-e", "0"], port } });
    assert.throws(() => r.app.start(r.wt, r.log), new RegExp(`port ${port} is in use`));
  });

  it("a repo that starts no app needs no browser and has nothing to stop", () => {
    const r = repo({});
    assert.deepEqual(r.app.start(r.wt, r.log), { kind: "none" });
    assert.equal(r.prepared(), 0);
  });
});
