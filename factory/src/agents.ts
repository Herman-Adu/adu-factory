// Agents as pinned data. An agent is a file in factory/agents/, shipped by the
// template and installed with the spine, so its text is pinned by the same SHA
// and hashed in factory.lock.json. The spine launches it with
// `claude -p --agents <json>`; nothing is copied into .claude/agents/.
//
// File format, `<name>.agent.md`:
//
//   ---
//   description: Rates the risk of a ticket and says whether it is ready.
//   role: intake
//   tools: Read, Grep, Glob
//   readOnly: true
//   ---
//   <the prompt>
//
// Everything after a colon is the value, so notes never go on those lines.
// `description` is one short line (the orchestrator sees it, and it costs
// context); `role` is one of ROLES; `tools` is required; `readOnly` is optional, and
// a readOnly agent may list only READ_ONLY_TOOLS.
// There is no `model:` line. The model comes from config.json `models[role]`
// (a tier such as "strong"), resolved to a model alias here, in one place.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { PAGE_TOOLS } from "./page.ts";
import type { Config, Risk } from "./schemas.ts";

export const ROLES = ["intake", "builder", "reviewer", "approver"] as const;
export type Role = (typeof ROLES)[number];

/**
 * The only tools a read-only agent may list. This is an allowlist on purpose: a
 * denylist of "write tools" misses anything it did not think of (PowerShell, Monitor,
 * scheduling and remote-trigger tools, Agent, every other mcp__ tool, tools added later).
 * Anything not named here is refused; widening the set is a reviewed change to the
 * template.
 *
 * `StructuredOutput` is how a schema-checked answer comes back (`--json-schema`). It
 * reads and writes nothing, and without it in the list Claude Code leaves the tool out,
 * ignores the schema, and still ends the run as `success` (observed, 2.1.332).
 *
 * The page tools act on the branch's own running app, in a browser limited to that app's origins (page-run.ts), and write
 * only screenshots, into the job folder.
 */
export const READ_ONLY_TOOLS: readonly string[] = ["Read", "Grep", "Glob", "StructuredOutput", ...PAGE_TOOLS];

/** Tier name to Claude Code model alias. config.json `tiers` overrides or extends it. */
export const DEFAULT_TIERS: Record<string, string> = { strong: "opus", standard: "sonnet", fast: "haiku" };

const KEYS = new Set(["description", "role", "tools", "readOnly"]);
const FILE = /^([a-z][a-z0-9-]*)\.agent\.md$/;
// A tool name, optionally scoped: `Read`, `mcp__x__y`, `Bash(git status:*)`.
const TOOL = /^[A-Za-z][\w:.*-]*(\([^()]*\))?$/;

export interface Agent {
  name: string;
  description: string;
  role: Role;
  tools: string[];
  readOnly: boolean;
  prompt: string;
}

export const lf = (text: string): string => text.replace(/\r\n/g, "\n");

/** sha256 of a text file as the lock records it: line endings normalised, so Windows and CI agree. */
export const hashText = (text: string): string => crypto.createHash("sha256").update(lf(text)).digest("hex");

export function parseAgent(file: string, source: string): Agent {
  const fail = (why: string): never => {
    throw new Error(`${file}: ${why}`);
  };
  const m = FILE.exec(path.basename(file));
  if (!m) return fail("file name must be <name>.agent.md (lowercase letters, digits, hyphens)");
  const name = m[1] as string;

  const text = lf(source);
  if (!text.startsWith("---\n")) return fail("must start with a --- frontmatter block");
  const end = text.indexOf("\n---\n", 4);
  if (end === -1) return fail("frontmatter is not closed with ---");

  const fm = new Map<string, string>();
  for (const line of text.slice(4, end).split("\n")) {
    if (line.trim() === "") continue;
    const kv = /^([A-Za-z]+):\s*(.*)$/.exec(line);
    if (!kv) return fail(`cannot read frontmatter line: ${line}`);
    const [, key, value] = kv as unknown as [string, string, string];
    if (!KEYS.has(key)) return fail(`unknown frontmatter key "${key}" (allowed: ${[...KEYS].join(", ")})`);
    if (fm.has(key)) return fail(`duplicate frontmatter key "${key}"`);
    fm.set(key, value.trim());
  }

  const description = fm.get("description") ?? "";
  if (description === "") fail("description is required");

  const role = fm.get("role");
  if (!ROLES.includes(role as Role)) fail(`role must be one of ${ROLES.join(", ")}`);

  const rawTools = fm.get("tools");
  if (rawTools === undefined || rawTools === "") {
    fail("tools is required: an agent with no tools line inherits every tool");
  }
  const tools = (rawTools as string).split(",").map((t) => t.trim());
  if (tools.some((t) => !TOOL.test(t))) fail(`tools must be a comma-separated list of tool names (got "${rawTools}")`);
  if (new Set(tools).size !== tools.length) fail("tools lists a tool twice");

  const ro = fm.get("readOnly") ?? "false";
  if (ro !== "true" && ro !== "false") fail(`readOnly must be true or false (got "${ro}")`);
  const readOnly = ro === "true";
  if (readOnly) {
    // A scoped form such as Read(src/**) is judged by its tool name.
    const bad = tools.filter((t) => !READ_ONLY_TOOLS.includes(t.split("(")[0] as string));
    if (bad.length > 0) {
      fail(`a readOnly agent may list only ${READ_ONLY_TOOLS.join(", ")} (not ${bad.join(", ")}); use readOnly: false for an agent that needs more`);
    }
  }

  const prompt = text.slice(end + 5).trim();
  if (prompt === "") fail("the prompt (everything after the frontmatter) is empty");

  return { name, description, role: role as Role, tools, readOnly, prompt };
}

/** Every `<name>.agent.md` in `dir`, validated, sorted by name. A missing directory is no agents. */
export function loadAgents(dir: string): Agent[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".agent.md"))
    .sort()
    .map((f) => parseAgent(f, fs.readFileSync(path.join(dir, f), "utf8")));
}

/** The tier an agent runs on. A reviewer's depends on its name, then on the job's risk, then on models.reviewer. */
export function tierFor(agent: Agent, config: Config, risk?: Risk | null): string {
  if (agent.role !== "reviewer") return config.models[agent.role];
  const t = config.reviewerTiers;
  const byName = t?.byName !== undefined && Object.hasOwn(t.byName, agent.name) ? t.byName[agent.name] : undefined;
  return byName ?? (risk ? t?.byRisk?.[risk] : undefined) ?? config.models.reviewer;
}

export function modelFor(agent: Agent, config: Config, risk?: Risk | null): string {
  const tier = tierFor(agent, config, risk);
  // Own properties only: a tier named "constructor" or "toString" must not resolve to
  // something inherited from Object.prototype and sail through as a "model".
  const table = Object.assign(Object.create(null) as Record<string, unknown>, DEFAULT_TIERS, config.tiers ?? {});
  const alias = Object.hasOwn(table, tier) ? table[tier] : undefined;
  if (typeof alias !== "string" || alias === "") {
    throw new Error(`${agent.name}: resolves to tier "${tier}" (config.models.${agent.role}${agent.role === "reviewer" ? " or config.reviewerTiers" : ""}), which is not a known tier`);
  }
  return alias;
}

/** The object `claude --agents` takes: keyed by agent name. */
export function cliAgents(agents: Agent[], config: Config, risk?: Risk | null): Record<string, { description: string; prompt: string; tools: string[]; model: string }> {
  return Object.fromEntries(
    agents.map((a) => [a.name, { description: a.description, prompt: a.prompt, tools: a.tools, model: modelFor(a, config, risk) }]),
  );
}

/** sha256 per file in `dir`, line endings normalised so Windows and CI agree. */
export function hashAgentsDir(dir: string): Record<string, string> {
  if (!fs.existsSync(dir)) return {};
  const out: Record<string, string> = {};
  for (const f of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, f);
    if (!fs.statSync(full).isFile()) continue;
    out[f] = hashText(fs.readFileSync(full, "utf8"));
  }
  return out;
}

/** What differs between the hashes of the files on disk and those recorded in `where`. `changed` says what an edited file means. */
export function hashDrift(now: Record<string, string>, locked: Record<string, string>, changed: string, where = "the lock"): string[] {
  const out: string[] = [];
  for (const [f, h] of Object.entries(locked)) {
    if (!Object.hasOwn(now, f)) out.push(`${f}: recorded in ${where} but missing on disk`);
    else if (now[f] !== h) out.push(`${f}: ${changed}`);
  }
  for (const f of Object.keys(now)) if (!Object.hasOwn(locked, f)) out.push(`${f}: on disk but not in ${where}`);
  return out;
}

/** Install and a sync must not both write these files, so a repo that gets them through its own template is sent there. */
export const INSTALL_AGAIN = "run the template's `node factory/bin/install.ts <this repo>`; in a repo made from a template that ships these files, take that template's next sync instead";

export const agentDrift = (dir: string, locked: Record<string, string>): string[] =>
  hashDrift(hashAgentsDir(dir), locked, "changed since install (edit it in the template, not here)");

/**
 * Copies the template's agents into a project. The target directory is removed
 * first, so an agent deleted upstream cannot linger as a runnable prompt.
 * Returns the per-file hashes for the lock.
 */
export function installAgents(templateDir: string, targetDir: string): Record<string, string> {
  // lstat, never existsSync: existsSync follows a symlink, and a symlinked directory
  // would let content outside the pinned commit install as if it were part of it.
  const present = lstatOrNull(templateDir) !== null;
  if (present) {
    assertRegular(templateDir);
    for (const f of fs.readdirSync(templateDir)) {
      if (!fs.lstatSync(path.join(templateDir, f)).isFile()) {
        throw new Error(`factory/agents must hold files only; ${f} is a directory`);
      }
    }
  }
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });
  // dereference as a second layer: whatever is copied is the file's own content.
  if (present) fs.cpSync(templateDir, targetDir, { recursive: true, dereference: true });
  return hashAgentsDir(targetDir);
}

/**
 * lstat, with only "does not exist" turned into null. Every other failure (EACCES, EIO,
 * ENOTDIR, a loop) is rethrown: reading one as "missing" would let the preflight pass
 * and the install fail halfway, leaving a partly updated project with the old lock.
 */
export const lstatOrNull = (p: string, lstat: (p: string) => fs.Stats = fs.lstatSync): fs.Stats | null => {
  try {
    return lstat(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
};

/**
 * Throws unless `p` is a real file, or a real directory holding only real files and
 * real directories all the way down. A symlink anywhere (including `p` itself, or a
 * dangling one) would install content that is not in the pinned template commit.
 * bin/install runs this on everything it copies.
 */
export function assertRegularPath(root: string, rel: string, opts: { required?: boolean } = {}): void {
  // lstat inspects only the last component, so a symlinked parent (factory -> elsewhere)
  // would pass assertRegular on factory/src. Walk every component from the root.
  // A path that does not exist is nothing to copy (an optional starter, an empty agents
  // dir) unless it is `required`: a missing source the install needs must fail the
  // preflight, not the copy, which would leave a half-updated project with the old lock.
  let cur = root;
  for (const part of rel.split("/")) {
    cur = path.join(cur, part);
    const st = lstatOrNull(cur);
    if (st === null) {
      if (opts.required) throw new Error(`${cur} is missing from the template, so the install cannot run`);
      return;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`${cur} is a symlink; the install copies real files only, so it stays pinned to the template commit`);
    }
  }
  assertRegular(cur);
}

export function assertRegular(p: string): void {
  const st = fs.lstatSync(p);
  if (st.isSymbolicLink()) throw new Error(`${p} is a symlink; the install copies real files only, so it stays pinned to the template commit`);
  if (st.isDirectory()) {
    for (const f of fs.readdirSync(p)) assertRegular(path.join(p, f));
  } else if (!st.isFile()) {
    throw new Error(`${p} is neither a regular file nor a directory`);
  }
}
