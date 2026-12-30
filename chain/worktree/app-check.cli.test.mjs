// Whether a branch that changed the app was ever seen running, through the real CLI: `cleared` and the `implement`
// rung answer from the branch's diff, whatever the ticket promised. Real git and real servers; `gh` is a preload.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { fakeGh } from "../fake-gh.mjs";
import { EXIT_WITH_TEST, freePorts, tempDir } from "../test-fixtures.mjs";
import { afterEach, beforeEach, describe, expect, it } from "../test-kit.mjs";
import { recordGate } from "./record.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");

describe("a branch that changed the app", { timeout: 180_000 }, () => {
  let base;
  let repo;
  let wt;
  let port;
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const engine = (cwd, ...args) => spawnSync(process.execPath, [ENGINE, ...args], { cwd, encoding: "utf8" });
  const ignored = (tree) => fs.appendFileSync(path.resolve(tree, git(tree, "rev-parse", "--git-path", "info/exclude")), "\n.dev-server.*\n");

  beforeEach(async () => {
    [port] = await freePorts(1);
    base = fs.realpathSync(tempDir("app-check-"));
    repo = path.join(base, "repo");
    wt = path.join(base, "worktrees", "feat-7-x");
    fs.mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    for (const file of ["app/old.txt", "scripts/a.txt"]) write(repo, file);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(repo, "worktree", "add", "-q", "-b", "feat/7-x", wt);
    ignored(wt);
  });
  afterEach(() => {
    if (fs.existsSync(path.join(wt, ".dev-server.json"))) engine(repo, "dev", "stop", wt);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function write(tree, file, text = file) {
    fs.mkdirSync(path.dirname(path.join(tree, file)), { recursive: true });
    fs.writeFileSync(path.join(tree, file), text);
  }
  /** Commits a change to each file, with both gates on record for it. */
  function change(...files) {
    for (const file of files) write(wt, file, `changed ${file}`);
    commit();
  }
  function commit() {
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "work");
    record();
  }
  function record() {
    for (const gate of ["verify", "review"]) recordGate(wt, gate, git(wt, "rev-parse", "HEAD"));
  }

  const devServer = () => {
    const script = path.join(base, "server.mjs");
    fs.writeFileSync(script, `import http from "node:http"; http.createServer((q, r) => r.end("ok")).listen(Number(process.argv[2]));${EXIT_WITH_TEST}`);
    return { devServer: { command: ["node", script, String(port)], port } };
  };
  const environment = (paths) => {
    const script = path.join(base, "stack.mjs");
    fs.writeFileSync(script, `import fs from "node:fs"; import path from "node:path";
const state = path.join(${JSON.stringify(base)}, path.basename(process.cwd()) + ".stack");
if (process.argv[2] === "start") fs.writeFileSync(state, "");
const up = fs.existsSync(state);
if (process.argv[2] === "status") console.log(JSON.stringify({ up, services: up ? [{ name: "admin", url: "http://" + path.basename(process.cwd()) + ".localhost:4300", health: "healthy" }] : [] }));`);
    const command = (verb) => ["node", script, verb];
    return { environment: { start: command("start"), stop: command("stop"), status: command("status"), ...(paths && { paths }) } };
  };
  const configure = (...parts) => fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify(Object.assign({ schemaVersion: 1, review: "local", verify: { steps: ["test"] } }, ...parts)));
  const app = { appPaths: ["app/**"] };

  const cleared = () => {
    const r = engine(wt, "cleared");
    return { status: r.status, app: r.stdout.split("\n").find((l) => l.startsWith("app: ")) };
  };
  function implementLine() {
    const gh = fakeGh(base, 'return "[]";');
    const r = spawnSync(process.execPath, [...gh, ENGINE, "rungs", "7"], { cwd: repo, encoding: "utf8" });
    return r.stdout.split("\n").find((l) => l.startsWith("implement #7"));
  }

  it("is not cleared until its dev server has been up, and stays cleared once it is stopped", () => {
    configure(devServer(), app);
    change("scripts/a.txt", "app/page.txt");
    expect(cleared().status).toBe(1);
    expect(cleared().app).toBe(`app: missing: app/page.txt is part of the app, and no server has been up here: node scripts/worktree.mjs dev start "${wt}", then check the pages it changes`);
    expect(implementLine()).toContain(`(app/page.txt is part of the app, and no server has been up here: node scripts/worktree.mjs dev start "${wt}"`);

    expect(engine(repo, "dev", "start", wt).status).toBe(0);
    expect(engine(repo, "dev", "stop", wt).status).toBe(0);
    expect(cleared()).toEqual({ status: 0, app: "app: has been up" });
    expect(implementLine()).toMatch(/ {2}✔$/);
  });

  it("scripts alone need no server, and neither does what only the base changed", () => {
    configure(devServer(), app);
    change("scripts/a.txt");
    write(repo, "app/from-main.txt");
    git(repo, "add", "app");
    git(repo, "commit", "-q", "-m", "main moves");
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(wt, "merge", "-q", "--no-ff", "-m", "Merge main", "main");
    record();
    expect(cleared()).toEqual({ status: 0, app: "app: not changed" });
    expect(implementLine()).toMatch(/ {2}✔$/);
  });

  it("a file moved out of the app changed it", () => {
    configure(devServer(), app);
    git(wt, "mv", "app/old.txt", "scripts/old.txt");
    commit();
    expect(cleared().app).toContain("app/old.txt is part of the app");
  });

  it("with no appPaths every file counts, and the message says so", () => {
    configure(devServer());
    change("scripts/a.txt");
    expect(cleared().app).toContain("scripts/a.txt is part of the app (worktree.config.json has no appPaths, so every file is)");
  });

  it("a verified template re-install changes no app", () => {
    configure(devServer());
    change("scripts/a.txt");
    recordGate(wt, "review", git(wt, "rev-parse", "HEAD"), "reinstall");
    expect(cleared()).toEqual({ status: 0, app: "app: not changed" });
  });

  it("in a repo with only an environment, that is what has to have been up", () => {
    configure(environment(), app);
    change("app/page.txt");
    expect(cleared().app).toContain(`node scripts/worktree.mjs env start "${wt}"`);
    expect(engine(repo, "env", "start", wt).status).toBe(0);
    expect(cleared()).toEqual({ status: 0, app: "app: has been up" });
  });

  it("containers started before a change have not shown it: not to what they are built from, nor to the app in them", () => {
    configure(environment(["docker/**"]), app);
    for (const [file, part] of [["docker/web.txt", "environment"], ["app/page.txt", "app"]]) {
      expect(engine(repo, "env", "start", wt).status).toBe(0);
      change(file);
      expect(cleared().app).toContain(`${file} is part of the ${part}, and the environment has not been started here with that commit: node scripts/worktree.mjs env start`);
    }
    expect(engine(repo, "env", "start", wt).status).toBe(0);
    change("scripts/a.txt");
    expect(cleared()).toEqual({ status: 0, app: "app: has been up" });
  });

  it("an environment started on an edit that was not committed does not vouch for the commit", () => {
    configure(environment(), app);
    write(wt, "app/new.txt");
    expect(engine(repo, "env", "start", wt).status).toBe(0);
    commit();
    expect(cleared().status).toBe(1);
    write(wt, "app/new.txt", "an edit");
    expect(engine(repo, "env", "start", wt).status).toBe(0);
    git(wt, "checkout", "-q", "--", "app/new.txt");
    expect(cleared().status).toBe(1);
  });

  it("a commit made while the environment starts is not in it", () => {
    const { environment: slow } = environment();
    const script = path.join(base, "late.mjs");
    fs.writeFileSync(script, `import { execFileSync } from "node:child_process"; import fs from "node:fs";
fs.writeFileSync("app/late.txt", ""); const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a]);
git("add", "-A"); git("commit", "-q", "-m", "late"); fs.writeFileSync(${JSON.stringify(path.join(base, "feat-7-x.stack"))}, "");`);
    configure({ environment: { ...slow, start: ["node", script] } }, app);
    expect(engine(repo, "env", "start", wt).status).toBe(0);
    record();
    expect(cleared().app).toContain("app/late.txt is part of the app");
  });

  it("with both, a page needs the dev server, and what the containers are made of needs the environment", () => {
    configure(devServer(), environment(["docker/**"]), app);
    change("app/page.txt");
    expect(cleared().app).toContain("dev start");
    change("docker/web.txt");
    expect(cleared().app).toContain("docker/web.txt is part of the environment, and the environment has not been started here with that commit: node scripts/worktree.mjs env start");
    expect(engine(repo, "env", "start", wt).status).toBe(0);
    expect(cleared().app).toContain("app/page.txt is part of the app"); // whatever web address the environment has
    expect(engine(repo, "dev", "start", wt).status).toBe(0);
    expect(cleared()).toEqual({ status: 0, app: "app: has been up" });
  });

  it("a repo that starts nothing is asked nothing", () => {
    configure();
    change("app/page.txt");
    expect(cleared()).toEqual({ status: 0, app: undefined });
  });
});
