// The app a review looks at, and the browser it looks with: the only place either is started. The app goes through the
// chain's engine, which picks the ports, checks health and stops only what belongs to the worktree.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { LOG_FILE, STILL_HELD, readServers } from "../../scripts/worktree/servers.mjs";
import { attempt } from "./attempt.ts";
import { runEngine, startWithEngine } from "./engine.ts";
import type { App } from "./page.ts";
import { loadWorktreeConfig } from "./store.ts";

/** Playwright's MCP server (Apache-2.0), pinned: it pins its own Playwright, and that the browser build. */
const PLAYWRIGHT_MCP = "@playwright/mcp@0.0.88";
const INSTALL_LIMIT_MS = 10 * 60_000;

/** How to run Playwright's MCP server. On Windows npx is a batch file, which needs a shell and so one whole line; no word of it needs quoting. */
export function browserCommand(...args: string[]): { command: string; args: string[]; shell: boolean } {
  const words = ["-y", PLAYWRIGHT_MCP, ...args];
  return process.platform === "win32" ? { command: ["npx", ...words].join(" "), args: [], shell: true } : { command: "npx", args: words, shell: false };
}

/** Fetches the browser when this machine lacks it; about a second when it is there. Throws when it cannot. */
function installBrowser(root: string): void {
  const { command, args, shell } = browserCommand("install-browser", "chrome-for-testing");
  const p = spawnSync(command, args, { cwd: root, encoding: "utf8", timeout: INSTALL_LIMIT_MS, shell });
  if (p.error) throw p.error;
  if (p.status !== 0) throw new Error(`the reviewers' browser could not be installed: ${(p.stderr || p.stdout).trim().slice(-1000)}`);
}

/**
 * The `--mcp-config` of one reviewer: a browser of its own, with nothing kept between runs, that requests the app's origins
 * only. That makes it harder for an agent that was talked into it to carry something out, and is no security boundary: Playwright
 * says so itself, and a redirect gets past the list. It works in `folder`, and refuses to save a file outside it.
 */
export function browserConfig(folder: string, app: Extract<App, { kind: "up" }>): Record<string, unknown> {
  const origins = [...new Set(app.services.map((s) => new URL(s.url).origin))].join(";");
  const wrapper = path.resolve(import.meta.dirname, "../bin/page-browser.ts");
  return { mcpServers: { page: { command: process.execPath, args: [wrapper, folder], env: { PLAYWRIGHT_MCP_ALLOWED_ORIGINS: origins } } } };
}

export interface AppRunner {
  /** Starts the worktree's app, with what it prints going to `log`. Throws when it could not be started at all, with nothing left running. */
  start: (worktree: string, log: string) => App;
  /** Stops it and adds what its servers printed to `log`. Throws when something is still up. */
  stop: (worktree: string, log: string) => void;
}

const isWeb = (url: string | null): url is string => url !== null && /^https?:/.test(url);

/** The app as the main checkout's worktree.config.json describes it: a branch cannot change the commands it is run with. */
export function engineApp(root: string, prepareBrowser: (root: string) => void = installBrowser): AppRunner {
  const { environment, devServer, devServers } = loadWorktreeConfig(root);
  const hasServers = devServer !== null || devServers !== null;
  const status = (worktree: string) => JSON.parse(runEngine(root, "env", "status", worktree).stdout) as { up: boolean; services: { name: string; url: string | null }[] };

  let copied = 0; // bytes of the servers' log that `log` has already
  const copyPrinted = (worktree: string, log: string): void => {
    const printed = path.join(worktree, LOG_FILE);
    if (!fs.existsSync(printed)) return;
    const bytes = fs.readFileSync(printed);
    fs.appendFileSync(log, bytes.subarray(copied));
    copied = bytes.length;
  };

  const stop: AppRunner["stop"] = (worktree, log) => {
    const problems: string[] = [];
    // Only what is on record: with none, a stop would wait for whoever else has the port, and the start then names them.
    if (readServers(worktree).length > 0) attempt(problems, "the dev server did not stop", () => {
      // The engine ends well when it leaves a server it cannot tie to the worktree, and says so. It may be this app's.
      const held = runEngine(root, "dev", "stop", worktree).stderr.split("\n").filter((l) => l.includes(STILL_HELD));
      if (held.length > 0) throw new Error(held.join("; "));
    });
    if (environment) attempt(problems, "the app environment did not stop", () => { runEngine(root, "env", "stop", worktree); });
    // Out of the worktree: a file git does not know stops the merge.
    attempt(problems, "the dev server's log is still in the worktree", () => {
      copyPrinted(worktree, log);
      fs.rmSync(path.join(worktree, LOG_FILE), { force: true, maxRetries: 10, retryDelay: 200 });
    });
    if (problems.length > 0) throw new Error(problems.join("; "));
  };

  const start: AppRunner["start"] = (worktree, log) => {
    if (!environment && !hasServers) return { kind: "none" };
    prepareBrowser(root);
    stop(worktree, log); // one that a killed run left up may serve an older round's code
    fs.writeFileSync(log, "");
    copied = 0;
    try {
      const services: Extract<App, { kind: "up" }>["services"] = [];
      let up = true;
      if (environment) {
        const { healthy, state } = bring(startWithEngine(root, log, "env", "start", worktree), () => status(worktree));
        up &&= healthy;
        services.push(...state.services.flatMap(({ name, url }) => (isWeb(url) ? [{ name, url }] : [])));
      }
      if (hasServers) {
        const { healthy, state } = bring(startWithEngine(root, log, "dev", "start", worktree), () => {
          const servers = readServers(worktree);
          if (servers.length === 0) throw new Error("no server is on record");
          return servers;
        });
        up &&= healthy;
        services.push(...state.map((s) => ({ name: s.name, url: `http://localhost:${s.port}` })));
      }
      if (up && services.length === 0) throw new Error("environment.status names no service with an http address, so there is no page to look at");
      if (up) return { kind: "up", services };
      copyPrinted(worktree, log);
      return { kind: "down", log };
    } catch (e) {
      const problems = [e instanceof Error ? e.message : String(e)];
      attempt(problems, "and then", () => stop(worktree, log));
      problems.push(`what the app printed is in ${log}`); // the stop moved it there
      throw new Error(problems.join("; "));
    }
  };

  return { start, stop };
}

/**
 * What a start left, told apart. It ended well: healthy. It ran and failed, or what it started is not healthy: the branch may be the
 * cause, so a reviewer judges it. Or it never got to the branch, which no reviewer can judge, so that throws: another app has the port or
 * address (exit 3), or the state cannot even be read, as with no container engine. `read` throws for the last.
 */
function bring<T>({ code, said }: { code: number | null; said: string }, read: () => T): { healthy: boolean; state: T } {
  if (code === 0) return { healthy: true, state: read() };
  if (code !== 1) throw new Error(said);
  try { return { healthy: false, state: read() }; } catch { throw new Error(said); } // what the start said is the better answer
}
