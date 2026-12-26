// `dev start` when one of two servers never answers as expected. A file of its own, to run beside the others: it
// waits out the engine's whole health limit, a minute.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EXIT_WITH_TEST } from "../test-fixtures.mjs";
import { expect, it } from "../test-kit.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");

const listen = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, () => resolve(s));
});

it("dev start fails and names the server that does not answer as expected, not the one that does", { timeout: 150_000 }, async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "servers-cli-")));
  const repo = path.join(base, "repo");
  const run = (...args) => spawnSync(process.execPath, [ENGINE, ...args], { cwd: repo, encoding: "utf8" });
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  const held = [await listen(), await listen()];
  const [web, api] = held.map((s) => s.address().port);
  await Promise.all(held.map((s) => new Promise((resolve) => s.close(resolve))));
  const script = path.join(base, "both.mjs");
  fs.writeFileSync(script, `import http from "node:http"; for (const p of [${web}, ${api}]) http.createServer((q, r) => { r.statusCode = p === ${api} ? 500 : 200; r.end(); }).listen(p);${EXIT_WITH_TEST}`);
  const devServers = { command: ["node", script], services: [{ name: "web", port: web }, { name: "api", port: api }] };
  fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, devServers, verify: { steps: ["test"] } }));
  try {
    const res = run("dev", "start", repo);
    expect(res.status).toBe(1);
    expect(res.stdout).toBe(`up: web http://localhost:${web}\n`);
    expect(res.stderr).toContain(`not answering 200 on :${api} (api)`);
  } finally {
    run("dev", "stop", repo);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
