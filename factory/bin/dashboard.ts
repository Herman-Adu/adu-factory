// bin/dashboard: the live, read-only job board.
//
//   node factory/bin/dashboard.ts [--port 4317]
//
// Serves factory/jobs on localhost and pushes every change to the open page. It never writes a
// job file and never calls bin/job. Open the printed URL, then move a job from another terminal.
import { execFileSync } from "node:child_process";

import { repoOfRemote } from "../src/chain-manifest.mjs";
import { loadConfig, mainRoot } from "../src/store.ts";
import { startDashboard } from "../dashboard/server.ts";

const DEFAULT_PORT = 4317;

const i = process.argv.indexOf("--port");
const port = i >= 0 ? Number(process.argv[i + 1]) : DEFAULT_PORT;
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error("usage: dashboard [--port <0-65535>]");
  process.exit(2);
}

const root = mainRoot();
let config = null;
try { config = loadConfig(root); } catch (e) { console.warn(`dashboard: no routed reviewers shown: ${(e as Error).message}`); }
let repo: string | null = null;
try {
  repo = repoOfRemote(execFileSync("git", ["remote", "get-url", "origin"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
} catch { /* no origin: cards show no links */ }

try {
  const dash = await startDashboard({ root, config, repo, port });
  console.log(`dashboard: ${dash.url}`);
  console.log("dashboard: read-only; watching factory/jobs. Ctrl+C to stop.");
} catch (e) {
  console.error(`dashboard: ${(e as NodeJS.ErrnoException).code === "EADDRINUSE" ? `port ${port} is in use; pass --port <n> (0 picks a free one)` : (e as Error).message}`);
  process.exit(1);
}
