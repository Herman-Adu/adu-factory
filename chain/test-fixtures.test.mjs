// A test run that is stopped partway, and one that leaves a folder behind: each on a real test process.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { EXIT_WITH_TEST, tempDir } from "./test-fixtures.mjs";
import { afterEach, describe, expect, it } from "./test-kit.mjs";
import { killTree, listenersOn, waitPortFree } from "./worktree/proc.mjs";

const here = import.meta.dirname;
const url = (file) => JSON.stringify(pathToFileURL(path.join(here, file)).href);
// A test process that this one starts is a run of its own, not a part of this run's report.
const { NODE_TEST_CONTEXT, ...env } = process.env;

describe("a test run that is stopped partway", { timeout: 60_000 }, () => {
  let port;
  let run;
  // Also after a failure: a run that is still up would keep this process from ending.
  afterEach(() => {
    run?.kill("SIGKILL");
    for (const pid of port ? listenersOn(port) : []) killTree(pid);
  });

  it("leaves no dev server behind, though its cleanup never ran", async () => {
    const base = tempDir("stopped-run-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: base });
    const file = path.join(base, "stopped.test.mjs");
    fs.writeFileSync(file, `
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { it } from "node:test";
import { EXIT_WITH_TEST } from ${url("test-fixtures.mjs")};
it("is stopped while its server is up", async () => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  fs.writeFileSync("server.mjs", 'import http from "node:http"; http.createServer((q, r) => r.end("ok")).listen(' + port + ');' + EXIT_WITH_TEST);
  fs.writeFileSync("worktree.config.json", JSON.stringify({ schemaVersion: 1, devServer: { command: ["node", "server.mjs"], port }, verify: { steps: ["test"] } }));
  const up = spawnSync(process.execPath, [${JSON.stringify(path.join(here, "worktree.mjs"))}, "dev", "start", "."], { encoding: "utf8" });
  process.send({ port, said: up.stdout + up.stderr });
  await new Promise(() => setInterval(() => {}, 1000));
});
${EXIT_WITH_TEST}`);
    run = spawn(process.execPath, [file], { cwd: base, env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const ended = new Promise((resolve) => run.once("exit", resolve));
    const up = await new Promise((resolve, reject) => {
      run.once("message", resolve);
      run.once("exit", (code) => reject(new Error(`the run ended by itself, exit ${code}`)));
    });
    port = up.port;
    expect(up.said).toContain(`up: http://localhost:${port}`);
    // Longer than a server takes to notice: it stays while the run does.
    expect(await waitPortFree(port, 1500)).toBe(false);

    run.kill("SIGKILL");
    await ended;
    expect(await waitPortFree(port, 10_000)).toBe(true);
  });
});

describe("the temp directory after a test run", () => {
  const SETUP = path.join(here, "test-temp-check.mjs");
  /** Run one test with this body as `npm test` does, with `temp` as the machine's temp directory. */
  function runTest(temp, body) {
    const file = path.join(tempDir("temp-check-"), "one.test.mjs");
    fs.writeFileSync(file, `import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { it } from "node:test";
import { tempDir } from ${url("test-fixtures.mjs")};
it("one", () => { ${body} });`);
    return spawnSync(process.execPath, ["--test", `--test-global-setup=${SETUP}`, file], { env: { ...env, TMPDIR: temp, TEMP: temp, TMP: temp }, encoding: "utf8" });
  }

  it("fails a run in which a test leaves a folder, names it, and still removes it", () => {
    const temp = tempDir("temp-");
    const res = runTest(temp, 'fs.mkdtempSync(path.join(os.tmpdir(), "forgotten-"));');
    expect(res.stdout).toContain("pass 1");
    expect(res.stderr).toContain("left in the temp directory: forgotten-");
    expect(res.status).toBe(1);
    expect(fs.readdirSync(temp)).toEqual([]);
  });

  it("passes a run whose folders come from tempDir", () => {
    const temp = tempDir("temp-");
    const res = runTest(temp, 'fs.writeFileSync(path.join(tempDir("kept-"), "a"), "a");');
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(fs.readdirSync(temp)).toEqual([]);
  });

  it("removes what a stopped run left, and nothing of a run that is still going or of another program", () => {
    const temp = tempDir("temp-");
    const stopped = spawnSync(process.execPath, ["-e", ""]).pid;
    for (const name of [`adu-test-${stopped}-x`, `adu-test-${process.pid}-x`, "adu-test-notes", "other"]) fs.mkdirSync(path.join(temp, name));
    expect(runTest(temp, "").status).toBe(0);
    expect(fs.readdirSync(temp).sort()).toEqual([`adu-test-${process.pid}-x`, "adu-test-notes", "other"].sort());
  });
});
