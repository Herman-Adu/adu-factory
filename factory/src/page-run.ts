// The browser a review looks with, on this machine: Playwright's, pinned. The app it looks at is in a sandbox (app-box.ts).
import { spawnSync } from "node:child_process";
import path from "node:path";

import type { App } from "./page.ts";

/** Playwright's MCP server (Apache-2.0), pinned: it pins its own Playwright, and that the browser build. */
const PLAYWRIGHT_MCP = "@playwright/mcp@0.0.88";
const INSTALL_LIMIT_MS = 10 * 60_000;

/** How to run Playwright's MCP server. On Windows npx is a batch file, which needs a shell and so one whole line; no word of it needs quoting. */
export function browserCommand(...args: string[]): { command: string; args: string[]; shell: boolean } {
  const words = ["-y", PLAYWRIGHT_MCP, ...args];
  return process.platform === "win32" ? { command: ["npx", ...words].join(" "), args: [], shell: true } : { command: "npx", args: words, shell: false };
}

/** Fetches the browser when this machine lacks it; about a second when it is there. Throws when it cannot. */
export function installBrowser(root: string): void {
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
