// The repo's own app environment, through the CLI: a stand-in for a container stack keeps its state
// outside the worktree, as a container engine does, so a stack left behind is there to be seen.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EXIT_WITH_TEST } from "../test-fixtures.mjs";
import { afterEach, beforeEach, describe, expect, it } from "../test-kit.mjs";
import { parseStatus, stopEnvironment, wasStarted } from "./environment.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");

describe("worktree.mjs env", { timeout: 120_000 }, () => {
  let base;
  let repo;
  let one;
  let two;
  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "env-cli-")));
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
    configure();
  });
  afterEach(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const run = (...args) => spawnSync(process.execPath, [ENGINE, ...args], { cwd: repo, encoding: "utf8" });
  const stack = (tree) => path.join(base, `${path.basename(tree)}.stack`);
  const isUp = (tree) => fs.existsSync(stack(tree));
  /** While this file exists, stop fails as it does with the container engine off. */
  const engineOff = (off) => (off ? fs.writeFileSync(path.join(base, "off"), "") : fs.rmSync(path.join(base, "off")));

  /** `host` is the web service's host, `{slug}` being the worktree's; `health` is what status reports for it. */
  function configure({ host = "web.{slug}.localhost:4300", health = "healthy" } = {}) {
    const script = path.join(base, "stack.mjs");
    fs.writeFileSync(script, `import fs from "node:fs"; import path from "node:path";
const slug = path.basename(process.cwd());
const base = ${JSON.stringify(base)};
const file = path.join(base, slug + ".stack");
const off = fs.existsSync(path.join(base, "off"));
const act = {
  start() { fs.writeFileSync(file, ""); console.log("creating containers"); if (off) { console.error("half way: port is already allocated"); process.exit(1); } },
  stop() { if (off) { console.error("cannot reach the container engine"); process.exit(1); } fs.rmSync(file, { force: true }); },
  status() {
    const up = fs.existsSync(file);
    const web = { name: "web", url: "http://" + ${JSON.stringify(host)}.replace("{slug}", slug), health: ${JSON.stringify(health)} };
    console.log(JSON.stringify({ up, services: up ? [web, { name: "db", url: null, health: "none" }] : [] }));
  },
};
act[process.argv[2]]();`);
    const command = (verb) => ["node", script, verb];
    const environment = { start: command("start"), stop: command("stop"), status: command("status") };
    fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, environment, verify: { steps: ["test"] } }));
  }

  it("has two worktrees' environments up together, and removing one stops only its own", () => {
    const up = run("env", "start", one);
    expect(up.status).toBe(0);
    expect(up.stdout).toBe("up: web http://web.feat-1-x.localhost:4300 (healthy)\nup: db (none)\n");
    expect(up.stderr).toContain("creating containers");
    expect(run("env", "start", two).status).toBe(0);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: one, encoding: "utf8" })).toBe("");

    const res = run("remove", "feat/1-x");
    expect(res.status).toBe(0);
    expect([isUp(one), isUp(two)]).toEqual([false, true]);
    expect(fs.existsSync(one)).toBe(false);
  });

  it("status prints what the repo's command says, as JSON alone", () => {
    run("env", "start", one);
    const { up, services } = JSON.parse(run("env", "status", one).stdout);
    expect(up).toBe(true);
    expect(services.map((s) => s.name)).toEqual(["web", "db"]);
    expect(JSON.parse(run("env", "status", two).stdout)).toEqual({ up: false, services: [] });
  });

  it("refuses a clash by the service, its address and the worktree that has it", () => {
    configure({ host: "localhost:4300" });
    expect(run("env", "start", one).status).toBe(0);
    const res = run("env", "start", two);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("web is at http://localhost:4300");
    expect(res.stderr.replaceAll("\\", "/")).toContain(one.replaceAll("\\", "/"));
    expect([isUp(one), isUp(two)]).toEqual([true, false]);
    // One stopped by hand holds nothing any more, whatever is on record.
    fs.rmSync(stack(one));
    expect(run("env", "start", two).status).toBe(0);
  });

  it("leaves one up that was up before a start that clashes", () => {
    configure({ host: "localhost:4300" });
    expect(run("env", "start", one).status).toBe(0);
    fs.writeFileSync(stack(two), "");
    const res = run("env", "start", one);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("was up before this start");
    expect(isUp(one)).toBe(true);
  });

  // Windows has no signal to send. What a Ctrl-C does there is described at SIGNALS in proc.mjs.
  it("an interrupted stop ends the removal: the worktree is kept", { skip: process.platform === "win32" }, async () => {
    const began = path.join(base, "began");
    fs.writeFileSync(path.join(base, "stack.mjs"), `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(began)}, ""); setInterval(() => {}, 1000);${EXIT_WITH_TEST}`);
    const engine = spawn(process.execPath, [ENGINE, "remove", "feat/1-x"], { cwd: repo, stdio: "ignore" });
    const ended = new Promise((resolve) => engine.once("exit", (code, signal) => resolve(signal)));
    while (!fs.existsSync(began)) await new Promise((r) => setTimeout(r, 50));
    engine.kill("SIGINT");
    expect(await ended).toBe("SIGINT");
    expect(fs.existsSync(one)).toBe(true);
  });

  it("sees a clash with an environment that was started by hand", () => {
    configure({ host: "localhost:4300" });
    fs.writeFileSync(stack(one), "");
    expect(run("env", "start", two).status).toBe(3);
  });

  it("a start that fails on a clash of its own names what is up elsewhere", () => {
    run("env", "start", one);
    engineOff(true);
    const res = run("env", "start", two);
    expect(res.status).toBe(1);
    expect(res.stderr.replaceAll("\\", "/")).toContain(`up in ${one.replaceAll("\\", "/")}: web http://web.feat-1-x.localhost:4300`);
  });

  it("does not clash with itself when its path is spelled another way", { skip: process.platform !== "win32" }, () => {
    configure({ host: "localhost:4300" });
    expect(run("env", "start", one).status).toBe(0);
    expect(run("env", "start", one[0].toLowerCase() + one.slice(1).toUpperCase()).status).toBe(0);
  });

  it("shows what status printed when it is not JSON", () => {
    fs.writeFileSync(path.join(base, "stack.mjs"), 'console.log("Docker is not running")');
    for (const verb of ["status", "start"]) {
      const res = run("env", verb, one);
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/not valid JSON; it printed: Docker is not running/);
    }
  });

  it("a stop that runs over its limit is a failed one: it stays on record as ours", async () => {
    run("env", "start", one);
    const forever = path.join(base, "forever.mjs");
    fs.writeFileSync(forever, `setInterval(() => {}, 1000);${EXIT_WITH_TEST}`);
    const problem = await stopEnvironment({ stop: ["node", forever] }, one, 500);
    expect(problem).toContain("did not end within");
    expect(wasStarted(one)).toBe(true);
  });

  it("an unhealthy service fails the start, by name", () => {
    configure({ health: "unhealthy" });
    const res = run("env", "start", one);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("web is unhealthy");
  });

  it("a start that fails half-way is still ours to stop", () => {
    engineOff(true);
    const res = run("env", "start", one);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("port is already allocated");
    expect(res.stderr).toContain("environment.start");
    expect(run("remove", "feat/1-x").status).toBe(1);
    engineOff(false);
    expect(run("remove", "feat/1-x").status).toBe(0);
    expect(isUp(one)).toBe(false);
  });

  it("a failed stop keeps a worktree whose environment the engine started, and a second try finishes", () => {
    run("env", "start", one);
    engineOff(true);
    const res = run("remove", "feat/1-x");
    expect(res.status).toBe(1);
    expect(res.stderr.trim().split("\n").at(-1)).toMatch(/environment.*stack\.mjs stop.*cannot reach the container engine.*re-run/);
    expect([fs.existsSync(one), isUp(one)]).toEqual([true, true]);
    engineOff(false);
    expect(run("cleanup", "feat/1-x").status).toBe(0);
    expect([fs.existsSync(one), isUp(one)]).toEqual([false, false]);
  });

  it("a failed stop of one it did not start warns with the command, and removes the worktree", () => {
    engineOff(true);
    const res = run("remove", "feat/1-x");
    expect(res.status).toBe(0);
    expect(res.stderr).toMatch(/warning: .*stack\.mjs stop.*cannot reach the container engine/);
    expect(fs.existsSync(one)).toBe(false);
  });

  it("still stops one it started when the config has no environment any more", () => {
    run("env", "start", one);
    fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] } }));
    expect(run("remove", "feat/1-x").status).toBe(0);
    expect(isUp(one)).toBe(false);
  });

  it("env stop stops it, and says when the repo has none", () => {
    run("env", "start", one);
    expect(run("env", "stop", one).status).toBe(0);
    expect(isUp(one)).toBe(false);
    fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] } }));
    const res = run("env", "start", one);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("has no environment");
  });
});

describe("parseStatus", () => {
  it("shows output that is not JSON, and output that is empty", () => {
    expect(() => parseStatus("Docker is not running\n")).toThrow(/not valid JSON.*Docker is not running/s);
    expect(() => parseStatus(" ")).toThrow(/it printed nothing/);
  });

  const web = { name: "web", url: "http://localhost:1", health: "healthy" };
  it.each([
    [[], /"up"/],
    [{ up: "yes", services: [] }, /"up"/],
    [{ up: true }, /"services"/],
    [{ up: true, services: [{ ...web, name: "" }] }, /name/],
    [{ up: true, services: [{ ...web, url: "localhost" }] }, /"web".*url/],
    [{ up: true, services: [{ ...web, health: "ok" }] }, /"web".*health/],
  ])("refuses another shape, and shows it: %s", ([value, re]) => {
    expect(() => parseStatus(JSON.stringify(value))).toThrow(re);
  });

  it("takes a service with no address, and leaves out what it does not know", () => {
    expect(parseStatus(JSON.stringify({ up: true, extra: 1, services: [{ name: "db", health: "starting", image: "pg" }] }))).toEqual({ up: true, services: [{ name: "db", url: null, health: "starting" }] });
  });
});
