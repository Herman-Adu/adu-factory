import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { EXIT_WITH_TEST, freePorts, tempDir } from "../test-fixtures.mjs";
import { afterEach, describe, expect, it } from "../test-kit.mjs";

import { chainOf, descendantsOf, freePort, isAlive, isPortFree, listenersOn, mentionsDir, ownedListeners, ownerOf, ownsPid, parseListeners, processTable, runCommand, waitPortFree } from "./proc.mjs";

describe("mentionsDir", () => {
  it("matches a whole path, either slash", () => {
    expect(mentionsDir(String.raw`node "C:\W\fix-82\node_modules\next" dev`, "C:/W/fix-82", true)).toBe(true);
    expect(mentionsDir("node --cwd=/home/a/fix-82", "/home/a/fix-82", false)).toBe(true);
  });
  it("does not match a longer sibling name", () => {
    expect(mentionsDir("node C:/w/fix-82-b/x", "C:/w/fix-82", true)).toBe(false);
    expect(mentionsDir("node /h/fix-82+other/x", "/h/fix-82", false)).toBe(false);
  });
  it("does not match a path that merely ends with the worktree's path", () => {
    expect(mentionsDir("node /backup/home/adu/worktrees/fix-82/node_modules/next", "/home/adu/worktrees/fix-82", false)).toBe(false);
  });
  it("refuses a quoted sibling whose name continues past a space", () => {
    expect(mentionsDir('node "C:/w/fix-82 other/node_modules/next" dev', "C:/w/fix-82", true)).toBe(false);
    expect(mentionsDir("node '/h/fix-82 other/x'", "/h/fix-82", false)).toBe(false);
  });
  it("still matches a quoted path that closes right after the directory, and an unquoted argument boundary", () => {
    expect(mentionsDir('node "C:/w/fix-82" dev', "C:/w/fix-82", true)).toBe(true);
    expect(mentionsDir('node "C:/w/x y/a" C:/w/fix-82 dev', "C:/w/fix-82", true)).toBe(true);
  });
  it("folds case only where the filesystem does", () => {
    expect(mentionsDir("node C:/W/FIX-82/x", "c:/w/fix-82", true)).toBe(true);
    expect(mentionsDir("node /H/fix-82/x", "/h/fix-82", false)).toBe(false);
  });
});

describe("listenersOn", () => {
  for (const host of ["127.0.0.1", "::1", "::"]) {
    it(`names the process that listens on ${host}`, async (t) => {
      const server = net.createServer();
      const bound = await new Promise((done) => server.once("error", () => done(false)).listen(0, host, () => done(true)));
      if (!bound) return t.skip(`this machine has no ${host}`);
      try {
        expect(listenersOn(server.address().port)).toEqual([process.pid]);
      } finally {
        server.close();
      }
    });
  }
});

describe("isPortFree", () => {
  const held = (host) => new Promise((resolve, reject) => {
    const srv = net.createServer().once("error", reject);
    srv.listen(0, host, () => resolve(srv));
  });
  // A server on one address only: Windows lets another bind the rest, and a request to localhost still reaches it.
  for (const host of ["127.0.0.1", "0.0.0.0", "::1", "::"]) {
    it(`says no while a server listens on ${host}, and yes once it is gone`, async (t) => {
      const srv = await held(host).catch(() => null);
      if (!srv) return t.skip(`this machine has no ${host}`);
      const { port } = srv.address();
      const during = await isPortFree(port);
      await new Promise((r) => srv.close(r));
      expect(during).toBe(false);
      expect(await isPortFree(port)).toBe(true);
    });
  }
});

describe("ownsPid", () => {
  const table = new Map([
    [10, { ppid: 1, cmd: "cmd.exe /c npm run dev" }],
    [11, { ppid: 10, cmd: "node C:/w/a/node_modules/next/dist/bin/next dev" }],
    [20, { ppid: 1, cmd: "someone-elses-editor" }],
  ]);
  it("walks down to the children", () => {
    expect(descendantsOf(10, table)).toEqual([10, 11]);
    expect(ownsPid(10, "C:/w/a", table)).toBe(true);
  });
  it("refuses a recycled pid that belongs to another program", () => {
    expect(ownsPid(20, "C:/w/a", table)).toBe(false);
  });
  it("takes a pathless process that started when it was recorded, and none that started at another time", () => {
    const at = Date.parse("2026-12-24T10:00:00Z");
    const started = (ms) => new Map([[30, { ppid: 1, cmd: "node server.mjs", started: at + ms }]]);
    expect(ownsPid(30, "C:/w/a", started(-500), at)).toBe(true);
    expect(ownsPid(30, "C:/w/a", started(60_000), at)).toBe(false);
    expect(ownsPid(30, "C:/w/a", started(-60_000), at)).toBe(false); // the clock was set back since
    expect(ownsPid(30, "C:/w/a", started(-500))).toBe(false); // a record from before start times were kept
    expect(ownsPid(30, "C:/w/a", new Map([[30, { ppid: 1, cmd: "node server.mjs", started: NaN }]]), at)).toBe(false);
  });
  it("reads when a real process started", () => {
    const started = processTable().get(process.pid).started;
    expect(Math.abs(started - (Date.now() - process.uptime() * 1000))).toBeLessThan(5000);
  });
  it("reads a path that is not ASCII as it is", { skip: process.platform === "win32" }, async () => {
    const before = process.env.LC_ALL;
    process.env.LC_ALL = "C.UTF-8";
    const child = spawn(process.execPath, ["-e", `setInterval(() => {}, 1000);${EXIT_WITH_TEST}`, "/home/josé/wt"], { stdio: "ignore" });
    try {
      await new Promise((resolve) => child.once("spawn", resolve));
      expect(processTable().get(child.pid).cmd).toContain("/home/josé/wt");
    } finally {
      child.kill();
      if (before === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = before;
    }
  });
  it("counts a pathless listener beneath the recorded launcher as ours, so one that survives the kill fails the stop", () => {
    const pathless = new Map([[10, { ppid: 1, cmd: "sh -c serve" }], [11, { ppid: 10, cmd: "node server.mjs" }], [12, { ppid: 1, cmd: "node other.mjs" }]]);
    const deps = { table: pathless, listeners: [11, 12] };
    expect(ownedListeners(3000, "C:/w/a", deps, 10)).toEqual([11]);
    expect(ownedListeners(3000, "C:/w/a", deps)).toEqual([]);
    const deep = new Map(Array.from({ length: 10 }, (_, i) => [i + 10, { ppid: i + 9, cmd: "sh" }])); // pnpm, turbo and their shells
    expect(ownedListeners(3000, "C:/w/a", { table: deep, listeners: [19] }, 10)).toEqual([19]);
  });
  it("refuses when the process table could not be read", () => {
    expect(ownsPid(10, "C:/w/a", new Map())).toBe(false);
  });
});

describe("parseListeners", () => {
  it("reads LISTENING pids on the port only", () => {
    const out = [
      "  TCP    0.0.0.0:3000    0.0.0.0:0    LISTENING    111",
      "  TCP    [::]:3000       [::]:0       LISTENING    111",
      "  TCP    127.0.0.1:3000  127.0.0.1:5   ESTABLISHED  222",
      "  TCP    0.0.0.0:30001   0.0.0.0:0    LISTENING    333",
      "  TCP    0.0.0.0:1337    0.0.0.0:0    LISTENING    444",
    ].join("\r\n");
    expect(parseListeners(out, 3000)).toEqual([111]);
  });
});

describe("ownerOf / chainOf", () => {
  const table = new Map([
    [1, { ppid: 0, cmd: "init" }],
    [2, { ppid: 1, cmd: "node C:/w/a/node_modules/next/dist/bin/next dev" }],
    [3, { ppid: 2, cmd: "next-server (v16)" }],
  ]);
  it("walks ancestors, nearest first", () => {
    expect(chainOf(3, table).map((c) => c.pid)).toEqual([3, 2, 1]);
  });
  it("names the owner through an ancestor, longest path winning", () => {
    expect(ownerOf(chainOf(3, table), ["C:/w", "C:/w/a"])).toBe("C:/w/a");
    expect(ownerOf(chainOf(3, table), ["C:/w/b"])).toBeNull();
  });
});

// Real processes on a real port: the bug is the OS's, so a mock would prove nothing.
const spawned = [];
let tmp;
afterEach(() => {
  for (const c of spawned.splice(0)) c.kill();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

/** A listener whose command line carries `marker` (a path), optionally closing after `closeAfterMs`. */
async function listen(port, marker, closeAfterMs) {
  const code = `require("net").createServer().listen(${port},()=>process.send("listening"));${closeAfterMs ? `setTimeout(()=>process.exit(0),${closeAfterMs});` : ""}${EXIT_WITH_TEST}`;
  const child = spawn(process.execPath, ["-e", code, marker], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  spawned.push(child);
  // The child says when it listens. Probing the port would bind it, and could take it from the child.
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  await new Promise((resolve, reject) => {
    child.once("message", resolve);
    child.once("error", reject);
    child.once("close", (status) => reject(new Error(`listener exited ${status} before listening: ${stderr}`)));
  });
  return child;
}

describe("freePort", () => {
  it("kills the worktree's own orphan, found with no pid file", async () => {
    tmp = tempDir("wt-own-");
    const [port] = await freePorts(1);
    const child = await listen(port, tmp);
    expect(listenersOn(port)).toContain(child.pid);
    const r = await freePort(port, tmp, { timeoutMs: 5000 });
    expect(r).toMatchObject({ free: true, killed: [child.pid], foreign: [] });
  });

  it("kills a pathless listener captured before its launcher died, and fails the stop when it survives", { timeout: 30000 }, async () => {
    tmp = tempDir("wt-orphan-");
    const [port] = await freePorts(1);
    const child = await listen(port, "next-server"); // nothing in its command line names tmp
    // Read once: a Windows read takes seconds, and one per freePort call overran the limit.
    const table = processTable();
    expect(table.has(child.pid)).toBe(true);
    expect(await freePort(port, tmp, { timeoutMs: 300, table })).toMatchObject({ killed: [], free: false });
    const r = await freePort(port, tmp, { timeoutMs: 5000, also: [child.pid], table });
    expect(r).toMatchObject({ free: true, killed: [child.pid] });
    const stuck = await listen(port, "next-server");
    const survived = await freePort(port, tmp, { timeoutMs: 300, also: [stuck.pid], kill: () => {}, table });
    expect(survived).toMatchObject({ free: false, killed: [stuck.pid] });
  });

  it("never touches a process from another checkout", async () => {
    tmp = tempDir("wt-mine-");
    const [port] = await freePorts(1);
    const child = await listen(port, path.join(os.tmpdir(), "some-other-checkout"));
    const r = await freePort(port, tmp, { timeoutMs: 600 });
    expect(r.killed).toEqual([]);
    expect(r.free).toBe(false);
    expect(r.foreign.map((h) => h.pid)).toEqual([child.pid]);
    expect(r.foreign[0].cmd).toContain("some-other-checkout");
    expect(child.exitCode).toBeNull();
  });

  it("waits for a port that frees late", async () => {
    tmp = tempDir("wt-late-");
    const [port] = await freePorts(1);
    await listen(port, tmp, 700);
    expect(await waitPortFree(port, 5000, 50)).toBe(true);
  });

  it("gives up at the timeout when the port stays busy", async () => {
    tmp = tempDir("wt-busy-");
    const [port] = await freePorts(1);
    await listen(port, "x");
    expect(await waitPortFree(port, 300, 50)).toBe(false);
  });

  it("does not kill a stale pid-file target: nothing listening means nothing to kill", async () => {
    tmp = tempDir("wt-stale-");
    const [port] = await freePorts(1);
    expect(await freePort(port, tmp, { timeoutMs: 300 })).toEqual({ killed: [], foreign: [], free: true });
  });
});

describe("runCommand", { timeout: 60_000 }, () => {
  it("ends a command at its own limit, with everything it started", async () => {
    const dir = tempDir("env-run-");
    const child = path.join(dir, "child.mjs");
    const beat = path.join(dir, "beat");
    fs.writeFileSync(child, `import fs from "node:fs"; setInterval(() => fs.writeFileSync(${JSON.stringify(beat)}, String(Date.now())), 50);${EXIT_WITH_TEST}`);
    fs.writeFileSync(path.join(dir, "parent.mjs"), `import { spawn } from "node:child_process"; spawn(process.execPath, [${JSON.stringify(child)}], { stdio: "inherit" });`);
    const res = await runCommand(["node", path.join(dir, "parent.mjs")], { cwd: dir, limit: 1500 });
    expect(res.ok).toBe(false);
    expect(res.problem).toContain("did not end within");
    const last = fs.readFileSync(beat, "utf8");
    await new Promise((r) => setTimeout(r, 500));
    expect(fs.readFileSync(beat, "utf8")).toBe(last);
  });

  it("listens for a signal once, however many commands run, and not after them", { skip: process.platform === "win32" }, async () => {
    const before = process.listenerCount("SIGINT");
    const all = [1, 2, 3].map(() => runCommand(["sleep", "0.3"], { cwd: os.tmpdir(), limit: 10_000 }));
    expect(process.listenerCount("SIGINT")).toBe(before + 1);
    expect((await Promise.all(all)).every((r) => r.ok)).toBe(true);
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  // Windows kills outright, so nothing can ignore it there.
  it("also ends a child that ignores the first signal, when nothing pipes its output", { skip: process.platform === "win32" }, async () => {
    const dir = tempDir("env-run-");
    const pidFile = path.join(dir, "pid");
    const child = `process.on("SIGTERM", () => {}); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);${EXIT_WITH_TEST}`;
    const parent = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "ignore" }); setInterval(() => {}, 1000);${EXIT_WITH_TEST}`;
    const res = await runCommand([process.execPath, "-e", parent], { cwd: dir, limit: 1500, output: "inherit" });
    expect(res.ok).toBe(false);
    await new Promise((r) => setTimeout(r, 200));
    expect(isAlive(Number(fs.readFileSync(pidFile, "utf8")))).toBe(false);
  });

  it("names a command that does not exist", async () => {
    const res = await runCommand(["no-such-command-196", "down"], { cwd: os.tmpdir(), limit: 10_000 });
    expect(res.ok).toBe(false);
    expect(res.problem).toContain("no-such-command-196 down");
  });
});
