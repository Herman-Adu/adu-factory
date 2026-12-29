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

/** Does what a refusal says: runs its git commands as written, and then `create` again. */
function follow(stderr) {
  const steps = [...stderr.matchAll(/^ {2}git (.*)$/gm)].map((m) => [...m[1].matchAll(/"([^"]*)"|(\S+)/g)].map((w) => w[1] ?? w[2]));
  expect(steps.length > 0).toBe(true);
  for (const step of steps) git(repo, ...step);
  expect(stderr).toContain("re-run create:");
  expect(create().status).toBe(0);
}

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

  it("with --no-setup runs nothing the branch could have written, and copies nothing: a factory job's code runs in a sandbox", () => {
    const setup = path.join(base, "setup.mjs");
    fs.writeFileSync(setup, `import fs from "node:fs"; fs.writeFileSync("ran.txt", "");`);
    configure({ copy: ["local.env"], postSetup: [["node", setup]] });
    fs.writeFileSync(inRepo("local.env"), "main");
    // A repo may keep its hooks in the tree, where a branch can change them.
    git(repo, "config", "core.hooksPath", "hooks");
    fs.mkdirSync(inRepo("hooks"));
    fs.writeFileSync(inRepo("hooks/post-checkout"), "#!/bin/sh\ntouch hooked.txt\n", { mode: 0o755 });
    git(repo, "add", "-f", "hooks");
    git(repo, "commit", "-q", "-m", "hooks");
    git(repo, "push", "-q", "origin", "main");

    const first = create("--no-setup");
    expect(first.status).toBe(0);
    expect(path.resolve(lastLine(first))).toBe(tree);
    expect(create("--no-setup").status).toBe(0);
    fs.rmSync(tree, { recursive: true });
    expect(create("--no-setup").status).toBe(0);
    for (const made of ["local.env", "ran.txt", "hooked.txt"]) expect(fs.existsSync(inTree(made))).toBe(false);

    // A person who takes it over gets the setup.
    expect(create().status).toBe(0);
    for (const made of ["local.env", "ran.txt"]) expect(fs.existsSync(inTree(made))).toBe(true);
  });

  it("runs none of the repo's environment commands in a --no-setup worktree: the branch may have changed what they start", () => {
    const env = path.join(base, "env.mjs");
    const log = path.join(base, "env.log");
    fs.writeFileSync(env, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(log)}, process.argv[2] + " in " + process.cwd() + "\\n"); console.log(JSON.stringify({ up: true, services: [] }));`);
    configure({ environment: { start: ["node", env, "start"], stop: ["node", env, "stop"], status: ["node", env, "status"] } });
    expect(create("--no-setup").status).toBe(0);
    expect(run("env", "start", repo).status).toBe(0); // asks the other worktrees what they have up
    expect(run("remove", "feat/7-x").status).toBe(0);
    expect(fs.existsSync(tree)).toBe(false);
    expect(read(log)).not.toContain("feat-7-x");
  });

  it("removes a worktree without setting off a hook or the fsmonitor the branch keeps in its tree", () => {
    configure({});
    git(repo, "config", "core.hooksPath", "hooks");
    git(repo, "config", "core.fsmonitor", "./hooks/fsmonitor");
    fs.mkdirSync(inRepo("hooks"));
    const ran = path.join(base, "hooked.txt");
    for (const hook of ["post-index-change", "fsmonitor"]) fs.writeFileSync(inRepo(`hooks/${hook}`), `#!/bin/sh\ntouch "${ran.replaceAll("\\", "/")}"\n`, { mode: 0o755 });
    git(repo, "add", "-f", "hooks");
    git(repo, "commit", "-q", "-m", "hooks");
    git(repo, "push", "-q", "origin", "main");
    expect(create("--no-setup").status).toBe(0);
    // What a build leaves: a file git has to look at again, after which `git status` writes the index.
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(inTree("hooks/post-index-change"), later, later);
    fs.rmSync(ran, { force: true }); // from the commit above
    expect(run("remove", "feat/7-x").status).toBe(0);
    expect(fs.existsSync(ran)).toBe(false);
  });

  it("checks an existing branch out with --no-setup without its filters, also those the config has for such a branch only", () => {
    configure({});
    const ran = path.join(base, "filtered.txt");
    fs.writeFileSync(path.join(base, "branch.config"), `[filter "own"]\n\tsmudge = "sh ./filter.sh"\n`);
    git(repo, "checkout", "-q", "-b", "feat/7-x");
    fs.writeFileSync(inRepo("filter.sh"), `echo ran > "${ran.replaceAll("\\", "/")}"\ncat\n`);
    fs.writeFileSync(inRepo("z.txt"), "z\n");
    fs.writeFileSync(inRepo(".gitattributes"), "z.txt filter=own\n");
    git(repo, "add", "-f", "filter.sh", "z.txt", ".gitattributes");
    git(repo, "commit", "-q", "-m", "filter");
    git(repo, "checkout", "-q", "main");
    git(repo, "config", "includeIf.onbranch:feat/**.path", path.join(base, "branch.config").replaceAll("\\", "/"));
    git(repo, "worktree", "add", "-q", "--no-checkout", tree, "feat/7-x");
    fs.rmSync(tree, { recursive: true }); // git still has it on record, and create makes it again
    expect(create("--no-setup").status).toBe(0);
    expect(read(inTree("z.txt")).trim()).toBe("z");
    expect(fs.existsSync(ran)).toBe(false);
    expect(git(tree, "status", "--porcelain") ?? "").toBe("");
  });

  it("checks out what a killed create left without files, with either flag, and never a worktree somebody else made that way", () => {
    configure({});
    git(repo, "branch", "feat/7-x");
    const add = (...lock) => git(repo, "worktree", "add", "-q", "--no-checkout", ...lock, tree, "feat/7-x");
    for (const flags of [[], ["--no-setup"]]) {
      add("--lock", "--reason", "worktree.mjs create has not finished its copies");
      expect(create(...flags).status).toBe(0);
      expect(git(tree, "status", "--porcelain") ?? "").toBe("");
      expect(run("remove", "feat/7-x").status).toBe(0);

      // Killed half-way: a file there can be cut off, or somebody's work since. It says what to do, and doing that is enough.
      add("--lock", "--reason", "worktree.mjs create has not finished its copies");
      fs.writeFileSync(inTree("tracked.txt"), "changed since");
      const refused = create(...flags);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("then delete that folder and re-run create");
      expect(read(inTree("tracked.txt"))).toBe("changed since");
      fs.rmSync(tree, { recursive: true });
      expect(create(...flags).status).toBe(0);
      expect(git(tree, "status", "--porcelain") ?? "").toBe("");
      expect(run("remove", "feat/7-x").status).toBe(0);
    }
    add();
    fs.writeFileSync(inTree("tracked.txt"), "a person's work");
    create("--no-setup");
    expect(read(inTree("tracked.txt"))).toBe("a person's work");
  });

  it("with --no-setup checks out what git itself would: only the part of the tree a sparse checkout asks for", () => {
    configure({});
    for (const dir of ["wanted", "other"]) {
      fs.mkdirSync(inRepo(dir));
      fs.writeFileSync(inRepo(`${dir}/x.txt`), "x");
    }
    git(repo, "add", "-f", "wanted", "other");
    git(repo, "commit", "-q", "-m", "two folders");
    git(repo, "push", "-q", "origin", "main");
    git(repo, "sparse-checkout", "set", "wanted");
    expect(create("--no-setup").status).toBe(0);
    expect(fs.existsSync(inTree("wanted/x.txt"))).toBe(true);
    expect(fs.existsSync(inTree("other"))).toBe(false);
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

  it("does the same when git failed after it had made the worktree", () => {
    configure({ copy: ["tracked.txt"] });
    fs.writeFileSync(inRepo("tracked.txt"), "local");
    const hook = inRepo(".git/hooks/post-checkout");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    expect(create().status).toBe(1);
    expect(read(inTree("tracked.txt"))).toBe("committed");

    expect(create().status).toBe(0);
    expect(read(inTree("tracked.txt"))).toBe("local");
  });

  it("does the same when it was killed while git made the worktree", async () => {
    configure({ copy: ["tracked.txt"] });
    fs.writeFileSync(inRepo("tracked.txt"), "local");
    const at = (name) => path.join(base, name).replaceAll("\\", "/");
    const hook = inRepo(".git/hooks/post-checkout");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, `#!/bin/sh\ntouch "${at("started")}"\nsleep 2\ntouch "${at("ended")}"\n`, { mode: 0o755 });
    const until = async (file) => {
      for (let i = 0; i < 300 && !fs.existsSync(file); i += 1) await new Promise((done) => setTimeout(done, 100));
      expect(fs.existsSync(file)).toBe(true);
    };
    const first = spawn(process.execPath, [...gh, ENGINE, "create", "feat/7-x"], { cwd: repo, stdio: "ignore" });
    const exited = once(first, "exit");
    await until(at("started"));
    first.kill("SIGKILL");
    await exited;
    await until(at("ended"));
    expect(read(inTree("tracked.txt"))).toBe("committed");

    expect(create().status).toBe(0);
    expect(read(inTree("tracked.txt"))).toBe("local");
  });

  it("keeps an edited file in a worktree made by hand after a create that made none, or after a removal", () => {
    const addAndEdit = () => {
      git(repo, "worktree", "add", "-q", tree, "feat/7-x");
      fs.writeFileSync(inTree("local.env"), "mine");
      expect(create().status).toBe(0);
      expect(read(inTree("local.env"))).toBe("mine");
    };
    configure({ copy: ["local.env"] });
    fs.writeFileSync(inRepo("local.env"), "main");
    git(repo, "branch", "feat/7-x");
    expect(create().status).toBe(1); // git makes no branch that exists
    addAndEdit();

    fs.mkdirSync(inRepo("blocked")); // cannot be copied, so the copies stay owed
    for (const remove of [() => run("remove", "feat/7-x"), () => git(repo, "worktree", "remove", "--force", "--force", tree)]) {
      fs.rmSync(inTree("local.env"));
      git(repo, "worktree", "remove", tree);
      git(repo, "branch", "-D", "feat/7-x");
      configure({ copy: ["blocked"] });
      expect(create().status).toBe(1);
      remove();
      expect(fs.existsSync(tree)).toBe(false);
      configure({ copy: ["local.env"] });
      addAndEdit();
    }
  });

  it("refuses a branch that is checked out in the main checkout, runs no setup there, and says what does work", () => {
    configure({ copy: ["tracked.txt"], postSetup: [["node", "-e", "process.exit(9)"]] });
    fs.writeFileSync(inRepo("tracked.txt"), "local");
    git(repo, "checkout", "-q", "-b", "feat/7-x");
    const res = create();
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/feat\/7-x is checked out in the main checkout/);
    expect(res.stderr).not.toContain("setup step failed");

    configure({ copy: ["tracked.txt"] });
    follow(res.stderr);
    expect(read(inTree("tracked.txt"))).toBe("local");
  });

  it("makes a worktree again whose folder is gone, with its commits and the copies a new one gets", () => {
    configure({ copy: ["tracked.txt"] });
    fs.writeFileSync(inRepo("tracked.txt"), "local");
    expect(create().status).toBe(0);
    git(tree, "commit", "-q", "--allow-empty", "-m", "work");
    fs.rmSync(path.dirname(tree), { recursive: true, force: true }); // with the folder it is in, git can end up with two records of it

    const res = create();
    expect(res.status).toBe(0);
    expect(path.resolve(lastLine(res))).toBe(tree);
    expect(read(inTree("tracked.txt"))).toBe("local");
    expect(execFileSync("git", ["log", "-1", "--format=%s"], { cwd: tree, encoding: "utf8" }).trim()).toBe("work");
    expect(fs.readdirSync(inRepo(".git/worktrees"))).toEqual(["feat-7-x"]);
  });

  it("does so too when the first create had not finished", () => {
    configure({ copy: ["blocked"] });
    fs.mkdirSync(inRepo("blocked")); // cannot be copied, so the copies stay owed
    expect(create().status).toBe(1);
    fs.rmSync(tree, { recursive: true, force: true });
    configure({ copy: ["tracked.txt"] });
    fs.writeFileSync(inRepo("tracked.txt"), "local");

    expect(create().status).toBe(0);
    expect(read(inTree("tracked.txt"))).toBe("local");
  });

  it("does so too in a folder that was left empty, and refuses one that has only other files", () => {
    configure({});
    expect(create().status).toBe(0);
    fs.rmSync(tree, { recursive: true, force: true });
    fs.mkdirSync(tree);
    fs.writeFileSync(inTree("other.txt"), "mine");
    const res = create();
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/other files are left in .*feat-7-x.*move or delete that folder and re-run create/);
    expect(res.stderr).not.toContain("making it again");
    expect(read(inTree("other.txt"))).toBe("mine");

    fs.rmSync(inTree("other.txt"));
    expect(create().status).toBe(0);
    expect(read(inTree("tracked.txt"))).toBe("committed");
  });

  it("leaves a lock that a person set", () => {
    configure({});
    expect(create().status).toBe(0);
    git(repo, "worktree", "lock", "--reason", "mine", tree);
    const locked = () => execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, encoding: "utf8" }).includes("locked mine");
    expect(create().status).toBe(0);
    expect(locked()).toBe(true);

    fs.rmSync(tree, { recursive: true, force: true });
    const res = create();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("locked: mine");
    expect(locked()).toBe(true);
    follow(res.stderr);
  });

  it("leaves a stranger on the recorded port running, says so, sets up, and keeps the record for a later stop", async () => {
    const [port] = await freePorts(1);
    configure({ postSetup: [["node", "-e", "require('fs').writeFileSync('ran.txt','')"]] });
    expect(create().status).toBe(0);
    const server = path.join(base, "server.mjs");
    fs.writeFileSync(server, `import http from "node:http"; http.createServer((q, r) => r.end("ok")).listen(${port}, () => console.log("up"));${EXIT_WITH_TEST}`);
    const holder = spawn(process.execPath, [server], { cwd: base });
    try {
      await once(holder.stdout, "data");
      const gone = spawnSync(process.execPath, ["-e", ""]).pid;
      fs.writeFileSync(inTree(".dev-server.json"), JSON.stringify({ servers: [{ name: null, port, pid: gone, startedAt: Date.now() }] }));
      for (let i = 0; i < 2; i += 1) {
        fs.rmSync(inTree("ran.txt"));
        const res = create();
        expect(res.status).toBe(0);
        expect(res.stderr).toMatch(new RegExp(`:${port} still held by pid ${holder.pid}`));
        expect(res.stderr).toContain("its record is kept");
        expect(fs.existsSync(inTree("ran.txt"))).toBe(true);
        expect(JSON.parse(read(inTree(".dev-server.json"))).servers.map((s) => s.port)).toEqual([port]);
      }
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
