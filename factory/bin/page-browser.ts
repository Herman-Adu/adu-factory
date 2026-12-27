// The browser of one page-viewing reviewer, as an MCP server on stdio. Started by Claude Code from the config that
// src/page-run.ts writes; nobody types it.
//
//   node factory/bin/page-browser.ts <folder>
//
// It exists for the working directory: Playwright saves a named file under it and refuses any path outside, and
// Claude Code would start the server in the job's worktree, which a reviewer must not write to.
import { spawn } from "node:child_process";

import { browserCommand } from "../src/page-run.ts";

const [folder] = process.argv.slice(2);
if (folder === undefined) {
  console.error("usage: page-browser <folder>");
  process.exit(2);
}
// `--ignore-https-errors`: a local app often has a certificate of its own, and only the app's origins can be reached.
const [cmd, ...args] = browserCommand("--headless", "--isolated", "--browser", "chromium", "--ignore-roots", "--ignore-https-errors", "--output-dir", ".") as [string, ...string[]];
const options = { cwd: folder, stdio: "inherit", windowsHide: true } as const;
const child = process.platform === "win32" ? spawn([cmd, ...args].join(" "), { ...options, shell: true }) : spawn(cmd, args, options);
child.once("error", (e) => { console.error(e.message); process.exit(1); });
child.once("exit", (code) => process.exit(code ?? 1));
