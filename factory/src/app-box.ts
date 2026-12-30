// The branch's app for a page review: started in a sandbox, by the chain's engine and with the main checkout's commands, and made
// reachable on this machine's own address and no other. The browser that looks at it runs here (page-run.ts).
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";

import { environmentFile } from "../../scripts/worktree/app-check.mjs";
import { isPortFree } from "../../scripts/worktree/proc.mjs";
import { LOG_FILE, RECORD_FILE, serversIn, serversOf as configuredServers } from "../../scripts/worktree/servers.mjs";
import { attempt, messageOf } from "./attempt.ts";
import type { WorktreeInfo } from "./build-launch.ts";
import { WORKSPACE, bringIn } from "./code-box.ts";
import { ENGINE } from "./engine.ts";
import { jobSandbox } from "./job-sandbox.ts";
import type { App } from "./page.ts";
import { installBrowser } from "./page-run.ts";
import { openSandbox, type Sandbox, type SbxHost } from "./sandbox.ts";
import { loadWorktreeConfig } from "./store.ts";

export interface AppRunner {
  /** Starts what the branch's `changed` files need of the app, with what it prints going to `log`. Throws when it could not be started at all, and says so when its sandbox is still there. */
  start: (wt: WorktreeInfo, changed: string[], log: string) => Promise<App>;
  /** Removes it and adds what its servers printed to `log`. Throws when either did not work, saying which. */
  stop: (log: string) => void;
}

const ENGINE_DIR = "/home/agent/engine";
const START_LOG = "/home/agent/app-start.log";
const START_LIMIT_MS = 30 * 60_000;
const LOG_LIMIT = 5 * 1024 * 1024;
/** Where the relay inside listens, one port up for each of the app's. High, so that an app is not on it. */
const RELAY_FROM = 47_100;

/**
 * Passes what comes to one port on to an app's. A published port is only passed to what listens on all of the sandbox's addresses, and a
 * dev server mostly listens on localhost. Its arguments are `<port here>:<the app's port>`.
 */
const RELAY = `const net = require("net");
for (const pair of process.argv.slice(1)) {
  const [from, to] = pair.split(":").map(Number);
  net.createServer((near) => {
    const far = net.connect({ port: to, host: "localhost" });
    near.on("error", () => far.destroy()); far.on("error", () => near.destroy());
    near.pipe(far).pipe(near);
  }).listen(from, "0.0.0.0");
}`;

const isWeb = (url: string | null): url is string => url !== null && /^https?:/.test(url);
const portOf = (url: URL): number => Number(url.port || (url.protocol === "https:" ? 443 : 80));

/** Whether anything answers there, whatever it says and whatever its certificate is. */
function answers(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (r: http.IncomingMessage) => { r.destroy(); resolve(true); };
    const request = url.startsWith("https:") ? https.get(url, { rejectUnauthorized: false, timeout: 10_000 }, done) : http.get(url, { timeout: 10_000 }, done);
    request.on("timeout", () => request.destroy(new Error("no answer")));
    request.on("error", () => resolve(false));
  });
}

/** The app's own port when it is free here, as an app can hold its own address; else any. */
async function hostPort(wanted: number): Promise<number> {
  if (await isPortFree(wanted)) return wanted;
  for (let i = 0; i < 20; i++) {
    const port = await new Promise<number>((resolve, reject) => {
      const s = net.createServer().once("error", reject).listen(0, "127.0.0.1", () => { const { port: p } = s.address() as net.AddressInfo; s.close(() => resolve(p)); });
    });
    if (await isPortFree(port)) return port; // `localhost` can also mean ::1, where another app may listen
  }
  throw new Error("no free port was found for the app on this machine");
}

/** The app as the main checkout's worktree.config.json describes it: a branch cannot change the commands it is run with. */
export function sandboxApp(sbx: SbxHost, root: string, issue: number, prepareBrowser: (root: string) => void = installBrowser): AppRunner {
  let box: Sandbox | null = null;

  const stop: AppRunner["stop"] = (log) => {
    const open = box;
    box = null;
    if (open === null) return;
    const problems: string[] = [];
    attempt(problems, "what the dev server printed was not read", () => copyPrinted(open, log));
    const left = open.close();
    if (left !== null) problems.push(left);
    if (problems.length > 0) throw new Error(problems.join("; "));
  };

  const start: AppRunner["start"] = async (wt, changed, log) => {
    const chain = loadWorktreeConfig(root);
    const { environment } = chain;
    const hasServers = configuredServers(chain) !== null;
    if (!environment && !hasServers) return { kind: "none" };
    // A page needs the dev servers only. Building the containers takes minutes, and a fault in them would say the app is down when it is not.
    const needsEnvironment = environment !== null && (!hasServers || environmentFile(chain, changed) !== undefined);
    prepareBrowser(root);
    fs.writeFileSync(log, "");
    const { spec, from } = jobSandbox(root, issue, "app", wt);
    const opened = openSandbox(sbx, spec);
    box = opened;
    try {
      opened.keepRunning(["sleep", "infinity"]);
      const { setupProblem } = bringIn(opened, from);
      if (setupProblem !== null) {
        fs.appendFileSync(log, setupProblem);
        return { kind: "down", log };
      }
      giveEngine(opened, root);
      const services: { name: string | null; url: string }[] = [];
      let up = true;
      if (needsEnvironment) {
        const { healthy, state } = bring(startInside(opened, log, "env"), () => environmentOf(opened));
        up &&= healthy;
        services.push(...state.services.flatMap(({ name, url }) => (isWeb(url) ? [{ name, url }] : [])));
      }
      if (hasServers) {
        const { healthy, state } = bring(startInside(opened, log, "dev"), () => serversOf(opened));
        up &&= healthy;
        services.push(...state.map((s) => ({ name: s.name, url: `http://localhost:${s.port}` })));
      }
      if (up && services.length === 0) throw new Error("environment.status names no service with an http address, so there is no page to look at");
      if (up) return { kind: "up", services: await publish(opened, services) };
      copyPrinted(opened, log);
      return { kind: "down", log };
    } catch (e) {
      const problems = [messageOf(e)];
      attempt(problems, "and then", () => stop(log));
      throw new Error([...problems, `what the app printed is in ${log}`].join("; "), { cause: e });
    }
  };

  return { start, stop };
}

/** The engine of this checkout, and the main checkout's description of the app over the branch's. */
function giveEngine(box: Sandbox, root: string): void {
  box.write(`${ENGINE_DIR}/worktree.mjs`, fs.readFileSync(ENGINE));
  const parts = path.join(path.dirname(ENGINE), "worktree");
  for (const file of fs.readdirSync(parts).filter((f) => f.endsWith(".mjs"))) box.write(`${ENGINE_DIR}/worktree/${file}`, fs.readFileSync(path.join(parts, file)));
  box.write(`${WORKSPACE}/worktree.config.json`, fs.readFileSync(path.join(root, "worktree.config.json")));
}

/** Its messages go to a file and not a pipe: what it started may keep them open, and a pipe would then never end. */
function startInside(box: Sandbox, log: string, what: "env" | "dev"): { code: number | null; said: string } {
  const r = box.exec(["sh", "-c", `node ${ENGINE_DIR}/worktree.mjs ${what} start ${WORKSPACE} > ${START_LOG} 2>&1`], { cwd: WORKSPACE, timeoutMs: START_LIMIT_MS });
  const said = box.tail(START_LOG, LOG_LIMIT)?.toString("utf8").trim() ?? "";
  fs.appendFileSync(log, `${said}\n`);
  return { code: r.status, said: said || r.stderr.trim() || `${what} start failed (exit ${r.status})` };
}

function environmentOf(box: Sandbox): { up: boolean; services: { name: string; url: string | null }[] } {
  const r = box.exec(["node", `${ENGINE_DIR}/worktree.mjs`, "env", "status", WORKSPACE], { cwd: WORKSPACE });
  if (r.status !== 0) throw new Error(r.stderr.trim() || "the environment's status could not be read");
  return JSON.parse(r.stdout.toString("utf8"));
}

function serversOf(box: Sandbox): { name: string | null; port: number }[] {
  const record = box.read(`${WORKSPACE}/${RECORD_FILE}`, LOG_LIMIT);
  if (record === null) throw new Error("no server is on record");
  return serversIn(record.toString("utf8"));
}

/** Adds what the dev servers printed. */
function copyPrinted(box: Sandbox, log: string): void {
  const printed = box.tail(`${WORKSPACE}/${LOG_FILE}`, LOG_LIMIT);
  if (printed === null) return;
  const before = fs.readFileSync(log, "utf8");
  const mark = "--- what the servers printed ---\n";
  fs.writeFileSync(log, `${before.split(mark)[0]}${mark}${printed.toString("utf8")}`); // all of it again, in place of what was read earlier
}

/** Makes each address reachable from here, and checks that it is. Throws for one that is not on the sandbox's own localhost. */
async function publish(box: Sandbox, services: { name: string | null; url: string }[]): Promise<{ name: string | null; url: string }[]> {
  const ports = new Map<number, number>(); // the app's port, and the one it has here
  const pairs: string[] = [];
  for (const { url } of services) {
    const at = new URL(url);
    if (!["localhost", "127.0.0.1"].includes(at.hostname)) throw new Error(`the app says it is at ${url}, and from a sandbox only an address on localhost can be reached here (docs/build-agent.md)`);
    const port = portOf(at);
    if (ports.has(port)) continue;
    const relay = RELAY_FROM + ports.size;
    const here = await hostPort(port);
    box.publish(relay, here);
    ports.set(port, here);
    pairs.push(`${relay}:${port}`);
  }
  box.keepRunning(["node", "-e", RELAY, ...pairs]);
  const reached = services.map(({ name, url }) => {
    const at = new URL(url);
    at.hostname = "localhost";
    at.port = String(ports.get(portOf(new URL(url))));
    return { name, url: at.pathname === "/" && at.search === "" ? at.origin : at.href };
  });
  for (const { url } of reached) {
    let ok = false;
    for (let i = 0; i < 20 && !ok; i++) {
      ok = await answers(url);
      if (!ok) await new Promise((r) => setTimeout(r, 500));
    }
    if (!ok) throw new Error(`the app is up in its sandbox, and ${url} does not answer here`);
  }
  return reached;
}

/**
 * What a start left, told apart. It ended well: healthy. It ran and failed, or what it started is not healthy: the branch may be the
 * cause, so a reviewer judges it. Or it never got to the branch, which no reviewer can judge, so that throws: two of the app's own services
 * want one port (exit 3), or the state cannot even be read, as with no container engine. `read` throws for the last.
 */
function bring<T>({ code, said }: { code: number | null; said: string }, read: () => T): { healthy: boolean; state: T } {
  if (code === 0) return { healthy: true, state: read() };
  if (code !== 1) throw new Error(said);
  try { return { healthy: false, state: read() }; } catch { throw new Error(said); } // what the start said is the better answer
}
