// The dashboard server: local, read-only, push-only.
//
//   GET /                         the page
//   GET /events                   server-sent events: `board` (the whole board, sent when it
//                                 changes) and `files` (job ids whose folder changed)
//   GET /api/jobs/<id>/files      the job folder's files
//   GET /api/jobs/<id>/file?path= one file, rendered to escaped HTML
//
// It reads factory/jobs and never writes there, and it never calls bin/job: the spine stays the
// only writer. Changes are noticed by watching the folder, so nothing polls.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import type { Config } from "../src/schemas.ts";
import { Refused, jobFolder, jobsDir, listFiles, readJobFile } from "./files.ts";
import { renderMarkdown, renderPlain } from "./markdown.ts";
import { readBoard, type Board } from "./model.ts";

export interface DashboardOptions {
  /** The main checkout: factory/jobs lives under it. */
  root: string;
  /** From factory/config.json, for the routed reviewers; null when it cannot be read. */
  config: Config | null;
  /** `owner/name`, for issue and PR links; null when there is no GitHub origin. */
  repo: string | null;
  /** 0 picks a free port. */
  port?: number;
}

export interface Dashboard {
  url: string;
  port: number;
  close(): Promise<void>;
}

const PAGE = path.join(import.meta.dirname, "page.html");
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const DEBOUNCE_MS = 40;
const HEARTBEAT_MS = 25_000;

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

export function startDashboard(opts: DashboardOptions): Promise<Dashboard> {
  const { root, config, repo } = opts;
  const clients = new Set<http.ServerResponse>();
  const page = fs.readFileSync(PAGE);

  const snapshot = (): Board => readBoard(root, config, repo);
  let board = snapshot();
  let boardJson = JSON.stringify(board);

  const send = (res: http.ServerResponse, event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const broadcast = (event: string, data: unknown) => { for (const res of clients) send(res, event, data); };

  // ---- watching ----------------------------------------------------------
  let timer: NodeJS.Timeout | null = null;
  let pending = new Set<string>();
  let everything = false;

  const flush = () => {
    timer = null;
    const ids = [...pending];
    const all = everything;
    pending = new Set();
    everything = false;
    board = snapshot();
    const json = JSON.stringify(board);
    if (json !== boardJson) { boardJson = json; broadcast("board", board); }
    // Files in a folder can change without job.json changing (a review, a note).
    if (ids.length || all) broadcast("files", { ids, all });
  };
  const schedule = (name: string | null) => {
    if (name) pending.add(name.split(/[\\/]/)[0]!); else everything = true;
    timer ??= setTimeout(flush, DEBOUNCE_MS);
  };

  let jobsWatcher: fs.FSWatcher | null = null;
  const detach = () => { jobsWatcher?.close(); jobsWatcher = null; };
  const attach = () => {
    if (jobsWatcher || !fs.existsSync(jobsDir(root))) return;
    try {
      jobsWatcher = fs.watch(jobsDir(root), { recursive: true }, (_event, name) => schedule(name));
      jobsWatcher.on("error", () => { detach(); schedule(null); });
    } catch { jobsWatcher = null; }
  };
  // factory/jobs may not exist yet, or may be removed and made again: watch its parent too.
  let parentWatcher: fs.FSWatcher | null = null;
  try {
    parentWatcher = fs.watch(path.join(root, "factory"), (_event, name) => {
      if (name && name !== "jobs") return;
      if (!fs.existsSync(jobsDir(root))) detach(); else attach();
      schedule(null);
    });
    parentWatcher.on("error", () => { /* the folder went away; nothing more to learn */ });
  } catch { /* no factory folder */ }
  attach();

  const heartbeat = setInterval(() => { for (const res of clients) res.write(": keep-alive\n\n"); }, HEARTBEAT_MS);
  heartbeat.unref();

  // ---- requests ----------------------------------------------------------
  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    // A refused request may carry a body we never read: close rather than reuse the connection.
    const refused = status === 403 || status === 405;
    res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8", ...(refused ? { Connection: "close" } : {}) });
    res.end(JSON.stringify(body));
  };

  const handle = (req: http.IncomingMessage, res: http.ServerResponse) => {
    req.resume(); // nothing here reads a request body; drain it so the refusal below reaches the client
    // A page on another site cannot reach us through a rebound name: only a local Host is served.
    if (!LOCAL_HOST.test(req.headers.host ?? "")) return json(res, 403, { error: "not a local host" });
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      return json(res, 405, { error: "this dashboard is read-only" });
    }
    const url = new URL(req.url ?? "/", "http://localhost");

    if (url.pathname === "/") {
      res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "text/html; charset=utf-8" });
      return res.end(req.method === "HEAD" ? undefined : page);
    }

    if (url.pathname === "/events") {
      res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "text/event-stream; charset=utf-8", Connection: "keep-alive" });
      res.write("retry: 1000\n\n");
      send(res, "board", board);
      clients.add(res);
      res.on("close", () => clients.delete(res));
      return;
    }

    const m = /^\/api\/jobs\/([^/]+)\/(files|file)$/.exec(url.pathname);
    if (m) {
      try {
        const folder = jobFolder(root, decodeURIComponent(m[1]!));
        if (m[2] === "files") return json(res, 200, { files: listFiles(folder) });
        const rel = url.searchParams.get("path");
        const text = readJobFile(folder, rel);
        const doc = rel!.endsWith(".md") ? renderMarkdown(text) : renderPlain(text);
        return json(res, 200, { path: rel, ...doc });
      } catch (e) {
        if (e instanceof Refused) return json(res, e.status, { error: e.message });
        if (e instanceof URIError) return json(res, 400, { error: "bad request" });
        return json(res, 500, { error: "could not read the file" });
      }
    }

    json(res, 404, { error: "not found" });
  };

  const server = http.createServer(handle);
  // Bound to the loopback address only: the board is local.
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        url: `http://localhost:${port}/`,
        port,
        close: () =>
          new Promise<void>((done) => {
            if (timer) clearTimeout(timer);
            clearInterval(heartbeat);
            detach();
            parentWatcher?.close();
            for (const res of clients) res.end();
            clients.clear();
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}
