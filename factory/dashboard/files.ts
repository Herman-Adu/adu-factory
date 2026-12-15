// The only way the dashboard touches a job's folder: list it, and read one file in it.
// Read-only by construction (nothing here opens for writing), and every path from a request is
// checked against the folder before a file is opened.
import fs from "node:fs";
import path from "node:path";

export const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const MAX_FILE_BYTES = 1024 * 1024;
const MAX_ENTRIES = 500;
const MAX_DEPTH = 4;

/** A request the dashboard will not serve. `status` is the HTTP code. */
export class Refused extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "Refused";
    this.status = status;
  }
}

export const jobsDir = (root: string): string => path.join(root, "factory/jobs");

/** The folder of a job id, or a refusal. The id is a single safe name, never a path. */
export function jobFolder(root: string, id: string): string {
  if (!JOB_ID.test(id)) throw new Refused(400, "not a job id");
  const folder = path.join(jobsDir(root), id);
  let st: fs.Stats;
  try { st = fs.lstatSync(folder); } catch { throw new Refused(404, "no such job"); }
  if (!st.isDirectory()) throw new Refused(404, "no such job");
  return folder;
}

export interface FileEntry { path: string; size: number }

/** Every regular file in the folder, as `/`-separated relative paths. Links and temp files are skipped. */
export function listFiles(folder: string): FileEntry[] {
  const out: FileEntry[] = [];
  const walk = (rel: string, depth: number) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(path.join(folder, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= MAX_ENTRIES) return;
      const next = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (depth < MAX_DEPTH) walk(next, depth + 1); continue; }
      if (!e.isFile() || e.name.endsWith(".tmp")) continue;
      try { out.push({ path: next, size: fs.statSync(path.join(folder, next)).size }); } catch { /* gone since the listing */ }
    }
  };
  walk("", 0);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** Read one file by its path relative to the job folder, or refuse. */
export function readJobFile(folder: string, rel: unknown): string {
  if (typeof rel !== "string" || !rel || rel.length > 300) throw new Refused(400, "a path is required");
  if (rel.includes("\0") || rel.includes("\\") || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) throw new Refused(403, "path leaves the job folder");
  const parts = rel.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) throw new Refused(403, "path leaves the job folder");

  // Walk down one name at a time: a link anywhere on the way is refused, so the final file
  // is inside the folder by its real location and not only by its spelling.
  let cur = folder;
  for (const part of parts) {
    cur = path.join(cur, part);
    let st: fs.Stats;
    try { st = fs.lstatSync(cur); } catch { throw new Refused(404, "no such file"); }
    if (st.isSymbolicLink()) throw new Refused(403, "path leaves the job folder");
  }
  const inside = path.relative(folder, cur);
  if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) throw new Refused(403, "path leaves the job folder");
  const st = fs.lstatSync(cur);
  if (!st.isFile()) throw new Refused(404, "no such file");
  if (st.size > MAX_FILE_BYTES) throw new Refused(413, "file is too large to show");
  return fs.readFileSync(cur, "utf8");
}
