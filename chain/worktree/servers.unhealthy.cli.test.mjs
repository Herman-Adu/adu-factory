// `dev start` when one of two servers never answers as expected. A file of its own, to run beside the others: it
// waits out the engine's whole health limit, a minute.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EXIT_WITH_TEST, freePorts, tempDir } from "../test-fixtures.mjs";
import { expect, it } from "../test-kit.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");

it("dev start fails and names the server that does not answer as expected, not the one that does", { timeout: 150_000 }, async () => {
  const base = fs.realpathSync(tempDir("servers-cli-"));
  const repo = path.join(base, "repo");
  const run = (...args) => spawnSync(process.execPath, [ENGINE, ...args], { cwd: repo, encoding: "utf8" });
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const [web, api] = await freePorts(2);
  const script = path.join(base, "both.mjs");
  fs.writeFileSync(script, `import http from "node:http"; for (const p of [${web}, ${api}]) http.createServer((q, r) => { r.statusCode = p === ${api} ? 500 : 200; r.end(); }).listen(p);${EXIT_WITH_TEST}`);
  const devServers = { command: ["node", script], services: [{ name: "web", port: web }, { name: "api", port: api }] };
  fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, devServers, verify: { steps: ["test"] } }));
  git("add", "worktree.config.json");
  git("commit", "-q", "-m", "work");
  try {
    const res = run("dev", "start", repo);
    expect(res.status).toBe(1);
    expect(res.stdout).toBe(`up: web http://localhost:${web}\n`);
    expect(res.stderr).toContain(`not answering 200 on :${api} (api)`);
    expect(run("cleared").stdout).toContain("app: missing: "); // it was never up
  } finally {
    run("dev", "stop", repo);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
