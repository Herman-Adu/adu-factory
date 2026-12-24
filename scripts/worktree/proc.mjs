// Process helpers shared by worktree.mjs and boot-check.mjs.

import { execFileSync } from "node:child_process";
import net from "node:net";

/** True when something answers `expect` (default 200) on http://localhost:<port><route>. */
export async function probe(port, route = "/", expect = 200) {
  try {
    const res = await fetch(`http://localhost:${port}${route}`, { signal: AbortSignal.timeout(3000) });
    return res.status === expect;
  } catch {
    return false;
  }
}

/** HTTP status, or 0 when nothing answers. */
export async function statusOf(port, route = "/") {
  try {
    return (await fetch(`http://localhost:${port}${route}`, { signal: AbortSignal.timeout(5000) })).status;
  } catch {
    return 0;
  }
}

/** True when nothing is bound to the port, whatever it would answer over HTTP. */
export function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, () => srv.close(() => resolve(true)));
  });
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Kill a process and its children. Children must have been spawned `detached` on POSIX. */
export function killTree(pid) {
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        process.kill(pid, "SIGTERM"); // not a group leader (an orphan found by port)
      }
    }
  } catch {
    /* already gone */
  }
}

// ---- Freeing a dev-server port (issue #82) ----------------------------------------------

// Windows and macOS compare paths without case; Linux does. Folding case on Linux would let
// `/Home/x` authorise a kill of `/home/x`.
const foldsCase = process.platform === "win32" || process.platform === "darwin";
const norm = (p, fold) => {
  const q = p.replace(/\\/g, "/");
  return fold ? q.toLowerCase() : q;
};

/**
 * True when `cmd` names `dir` as a complete path: the match starts at an argument boundary
 * (start, whitespace, quote, `=`) and ends at one (end, `/`, whitespace, quote). So neither
 * `/backup/<dir>` nor `<dir>+other` nor `<dir>-b` counts. It authorises killing, so it is strict.
 */
export function mentionsDir(cmd, dir, fold = foldsCase) {
  const c = norm(cmd, fold);
  const d = norm(dir, fold).replace(/\/+$/, "");
  if (!d) return false;
  for (let at = c.indexOf(d); at >= 0; at = c.indexOf(d, at + 1)) {
    const before = c[at - 1];
    const after = c[at + d.length];
    if (!((before === undefined || /[\s"'=]/.test(before)) && (after === undefined || /[\s"'/]/.test(after)))) continue;
    // Whitespace inside an open quote means the path goes on (`"<dir> other/x"`): ambiguous, so refuse.
    if (after !== undefined && /\s/.test(after) && insideQuote(c, at + d.length)) continue;
    return true;
  }
  return false;
}

/** True when index `upto` of `s` falls inside a quoted argument. A stray apostrophe flips this
 * the wrong way, which only ever refuses a kill. */
function insideQuote(s, upto) {
  let quote = null;
  for (let i = 0; i < upto; i += 1) {
    if (quote) {
      if (s[i] === quote) quote = null;
    } else if (s[i] === '"' || s[i] === "'") quote = s[i];
  }
  return quote !== null;
}

/** `pid` and everything beneath it (a spawned `npm run dev` has the real server as a child). */
export function descendantsOf(pid, table) {
  const out = [pid];
  for (let i = 0; i < out.length; i += 1) {
    for (const [p, v] of table) if (v.ppid === out[i] && !out.includes(p)) out.push(p);
  }
  return out;
}

/** True when a process that started at `started` is the one recorded, right after its spawn, at `recordedAt`.
 * `ps` gives whole seconds derived from the boot time, so it can read early or late; Windows is exact. NaN or
 * undefined says no, and so does a clock that was set since: the server is then left running and named. */
const RECORD_MS = 2000;
const LATE_MS = process.platform === "win32" ? 0 : 2000;
const isRecorded = (started, recordedAt) => started >= recordedAt - RECORD_MS && started <= recordedAt + LATE_MS;

/** True when `pid` is still this worktree's server and not a recycled number: it started when the record
 * was made (`recordedAt`, ms), or it or a process beneath it has `dir` in its command line. An unreadable
 * table says no. */
export function ownsPid(pid, dir, table = processTable(), recordedAt = undefined) {
  if (!table.has(pid)) return false;
  if (isRecorded(table.get(pid).started, recordedAt)) return true;
  return descendantsOf(pid, table).some((p) => mentionsDir(table.get(p).cmd, dir));
}

/** Pids in LISTEN state on `port`, from `netstat -ano` output. */
export function parseListeners(netstat, port) {
  const pids = new Set();
  for (const line of netstat.split(/\r?\n/)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 5 || !/^TCP/i.test(f[0]) || !/^LISTEN/i.test(f[3])) continue;
    if (f[1].endsWith(`:${port}`)) pids.add(Number(f[4]));
  }
  return [...pids].filter((n) => n > 0);
}

// pid, ppid, then `Thu Dec 24 10:00:00 2026` where ps has it, then the command line.
const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(?:([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+)?(.*)$/;

/** What `ps` prints. English dates in UTC, so they parse and no hour comes twice; the character set stays
 * the user's, or a path that is not ASCII would be garbled and never match. */
function listProcesses() {
  const { LC_ALL, ...rest } = process.env;
  const env = { ...rest, ...(LC_ALL ? { LC_CTYPE: LC_ALL } : {}), LC_TIME: "C", TZ: "UTC" };
  const ps = (columns) => execFileSync("ps", ["-eo", columns], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env });
  try {
    return ps("pid=,ppid=,lstart=,args=");
  } catch {
    return ps("pid=,ppid=,args="); // a ps without start times: only a command line can prove a process ours
  }
}

/** Map pid -> { ppid, cmd, started } for every process; `started` is in ms, NaN when unknown. Empty when the table cannot be read. */
export function processTable() {
  const table = new Map();
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell",
        ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,@{n='Started';e={if ($_.CreationDate) {([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}}} | ConvertTo-Json -Compress"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 },
      );
      for (const p of [].concat(JSON.parse(out))) table.set(p.ProcessId, { ppid: p.ParentProcessId, cmd: p.CommandLine ?? "", started: p.Started ?? NaN });
    } else {
      for (const line of listProcesses().split("\n")) {
        const m = PS_LINE.exec(line);
        if (m) table.set(Number(m[1]), { ppid: Number(m[2]), cmd: m[4], started: m[3] ? Date.parse(`${m[3]} UTC`) : NaN });
      }
    }
  } catch {
    /* unreadable: callers treat an unknown holder as foreign, which is the safe side */
  }
  return table;
}

/** Pids listening on `port`. */
export function listenersOn(port) {
  try {
    if (process.platform === "win32") {
      return parseListeners(execFileSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }), port);
    }
    const out = execFileSync("lsof", ["-t", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return out.split("\n").map(Number).filter((n) => n > 0);
  } catch {
    return [];
  }
}

/** The pid and its ancestors (nearest first, capped), as { pid, cmd }. A server's own
 * command line often lacks the path (`next-server`), so an ancestor's can identify it. */
export function chainOf(pid, table, depth = 6) {
  const chain = [];
  const seen = new Set();
  for (let p = pid; p && table.has(p) && !seen.has(p) && chain.length < depth; p = table.get(p).ppid) {
    seen.add(p);
    chain.push({ pid: p, cmd: table.get(p).cmd });
  }
  return chain;
}

/** Which of `dirs` a process chain belongs to (the longest match), or null. */
export function ownerOf(chain, dirs) {
  const hits = dirs.filter((d) => chain.some((c) => mentionsDir(c.cmd, d)));
  return hits.sort((a, b) => b.length - a.length)[0] ?? null;
}

/** Who holds `port`: { pid, cmd, chain } for each listener. */
export function holdersOf(port, { table = processTable(), listeners = listenersOn(port) } = {}) {
  return listeners.map((pid) => ({ pid, cmd: table.get(pid)?.cmd ?? "(unknown)", chain: chainOf(pid, table) }));
}

/** Poll until nothing is bound to `port`, or `timeoutMs` passes. */
export async function waitPortFree(port, timeoutMs = 10000, intervalMs = 250) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await isPortFree(port)) return true;
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/** Pids listening on `port` that belong to `dir` now, or run beneath `launcher`, a pid known to be its server. Capture these before killing the launcher:
 * a listener whose own command line lacks the path loses its path-bearing ancestor with it. */
export function ownedListeners(port, dir, { table = processTable(), ...deps } = {}, launcher = undefined) {
  const beneath = launcher === undefined ? [] : descendantsOf(launcher, table);
  return holdersOf(port, { table, ...deps }).filter((h) => beneath.includes(h.pid) || h.chain.some((c) => mentionsDir(c.cmd, dir))).map((h) => h.pid);
}

/**
 * Free `port` of whatever belongs to the worktree `dir`. Kills a listener only when it, or an
 * ancestor, has `dir` in its command line, or it is in `also` (captured as owned before its
 * launcher died); anything else is returned as `foreign` and left alone.
 * Returns { killed: pids, foreign: holders, free: boolean }.
 */
export async function freePort(port, dir, { timeoutMs = 10000, kill = killTree, also = [], ...deps } = {}) {
  const killed = [];
  for (const h of holdersOf(port, deps)) {
    if (!also.includes(h.pid) && !h.chain.some((c) => mentionsDir(c.cmd, dir))) continue;
    kill(h.pid);
    killed.push(h.pid);
  }
  const free = await waitPortFree(port, timeoutMs);
  const foreign = free ? [] : holdersOf(port, deps);
  return { killed, foreign, free };
}
