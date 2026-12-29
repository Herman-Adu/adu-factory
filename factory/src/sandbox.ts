// Where the branch's code runs: a Docker Sandbox (`sbx`), a microVM of its own. This file is the only one that runs `sbx`.
// Nothing of the host is mounted in one, so the job folder, the main checkout and its ignored files are not there: what goes in
// and comes out is copied, file by file (code-box.ts). Clone mode is not used, because it mounts the whole main checkout,
// ignored files and job folders included, for reading.
// Fail closed: a machine that is not ready, or a sandbox that is not as asked, throws. Nothing falls back to the host.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { z } from "zod";

import type { PackageManager } from "../../scripts/worktree/package-manager.mjs";
import { messageOf } from "./attempt.ts";
import type { SandboxConfig } from "./schemas.ts";

export interface SbxResult {
  /** Null when it could not run, or was stopped at its limit. */
  status: number | null;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
}

/** How `sbx` is run. Injected, so that the rules here are testable on a machine without it. */
export interface SbxHost {
  run: (args: string[], opts?: { input?: string | Buffer; timeoutMs?: number }) => SbxResult;
  /** Starts one that stays up beside this process; returns what ends it. */
  detach: (args: string[]) => () => void;
}

/** Its installer puts it on PATH for terminals opened afterwards, so on Windows its own folder is looked in too. */
function sbxCommand(): string {
  const installed = path.join(process.env["LOCALAPPDATA"] ?? "", "DockerSandboxes/bin/sbx.exe");
  return process.platform === "win32" && fs.existsSync(installed) ? installed : "sbx";
}

export const realSbx = (command: string = sbxCommand()): SbxHost => ({
  run: (args, { input = "", timeoutMs = 5 * 60_000 } = {}) => {
    const p = spawnSync(command, args, { input, timeout: timeoutMs, maxBuffer: 1024 * 1024 * 1024, windowsHide: true });
    const timedOut = p.error !== undefined && "code" in p.error && p.error.code === "ETIMEDOUT";
    return { status: p.error ? null : p.status, stdout: p.stdout ?? Buffer.alloc(0), stderr: `${p.stderr ?? ""}${p.error ? p.error.message : ""}`, timedOut };
  },
  detach: (args) => {
    const child = spawn(command, args, { stdio: "ignore", windowsHide: true });
    child.on("error", () => { /* what needed it then finds the sandbox stopped, and says so */ });
    child.unref();
    return () => { child.kill(); };
  },
});

/** `claude`: signed in to Claude, for the builder. `shell`: not signed in to anything, for checks and the app. */
export type SandboxAgent = "claude" | "shell";
export const ROLES = ["build", "gate", "app"] as const;
export type SandboxRole = (typeof ROLES)[number];

export interface SandboxSpec {
  /** The main checkout. */
  root: string;
  issue: number;
  role: SandboxRole;
  agent: SandboxAgent;
  packageManager: PackageManager;
  /** The `sandbox` part of factory/config.json. */
  config: SandboxConfig | undefined;
}

export interface Sandbox {
  name: string;
  /** Runs a command inside and waits for it. */
  exec: (command: string[], opts?: { input?: string | Buffer; cwd?: string; timeoutMs?: number }) => SbxResult;
  write: (file: string, data: string | Buffer) => void;
  /** A file's bytes, or null when there is none. Throws when it is larger than `limit`: what is inside is not trusted. */
  read: (file: string, limit: number) => Buffer | null;
  /** The last `limit` bytes of a file, or null when there is none. */
  tail: (file: string, limit: number) => Buffer | null;
  /** Leaves a command running beside this process until the sandbox is closed. Without one it stops by itself between commands, and what runs in it ends. */
  keepRunning: (command: string[]) => void;
  /** Makes a port inside reachable on this machine, and from no other. */
  publish: (port: number, hostPort: number) => void;
  /** Removes it, with everything in it. Returns why it is still there, or null. */
  close: () => string | null;
}

// Read from the ends of the machine that matter, and no more: a field that is added is no reason to refuse, one that is gone is.
const SettingsList = z.array(z.object({ key: z.string(), value: z.unknown() }));
const SecretList = z.object({ secrets: z.array(z.object({ scope: z.string(), name: z.string() })), custom_secrets: z.array(z.unknown()) });
const PolicyList = z.object({ rules: z.array(z.object({ decision: z.string(), scope: z.string(), resource_type: z.string(), resources: z.array(z.string()), status: z.string() })) });
const TemplateList = z.array(z.object({ repository: z.string(), tag: z.string() }));
const Mounts = z.object({ host_mounts: z.array(z.unknown()), runtime_mounts: z.array(z.unknown()) });

const said = (r: SbxResult): string => (r.stderr.trim() || r.stdout.toString("utf8").trim() || (r.timedOut ? "it took too long" : `exit ${r.status}`)).slice(-1000);

/** Runs `sbx` and reads the JSON it prints. Throws when it fails or prints something else than it did when this was written. */
function ask<T>(sbx: SbxHost, args: string[], shape: z.ZodType<T>): T {
  const r = sbx.run(args);
  const what = `\`sbx ${args.filter((a) => a !== "--json").join(" ")}\``;
  if (r.status !== 0) throw new Error(`${what} failed: ${said(r)}`);
  let value: unknown;
  try { value = JSON.parse(r.stdout.toString("utf8")); } catch { throw new Error(`${what} did not print JSON`); }
  const parsed = shape.safeParse(value);
  if (!parsed.success) throw new Error(`${what} printed something this version of the factory does not know, so what it says is not trusted`);
  return parsed.data;
}

function must(sbx: SbxHost, args: string[]): SbxResult {
  const r = sbx.run(args);
  if (r.status !== 0) throw new Error(`\`sbx ${args.filter((a) => !a.startsWith("--")).slice(0, 2).join(" ")}\` failed: ${said(r)}`);
  return r;
}

/** Settings that are on by default and lead out of a sandbox. */
const MUST_BE_OFF: Record<string, string> = {
  "ssh.agentForwardingEnabled": "code inside could use this machine's SSH keys, and so its GitHub login",
  "browser.enabled": "code inside could open any address in this machine's browser",
};

/** The network rules, for one sandbox or for the machine. A deny that is not in force is left out; an allow never is. */
const networkRules = (sbx: SbxHost, name?: string) =>
  ask(sbx, ["policy", "ls", ...(name === undefined ? [] : [name]), "--json"], PolicyList).rules
    .filter((r) => !r.resource_type.startsWith("filesystem") && (r.decision !== "deny" || r.status === "active"));

/** What stands in the way of a safe sandbox from this template on this machine, each with what puts it right. Changes nothing. */
export function readiness(sbx: SbxHost, agent: SandboxAgent, template: string): string[] {
  const version = sbx.run(["version"]);
  if (version.status !== 0) return [`Docker Sandboxes (\`sbx\`) does not run here: ${said(version)}. docs/build-agent.md says how to set it up`];
  const problems: string[] = [];
  const check = (look: () => void) => { try { look(); } catch (e) { problems.push(messageOf(e)); } };
  check(() => {
    const settings = ask(sbx, ["settings", "ls", "--json"], SettingsList);
    for (const [key, why] of Object.entries(MUST_BE_OFF)) {
      if (settings.find((s) => s.key === key)?.value !== false) problems.push(`${key} is not off, so ${why}: run \`sbx settings set ${key} false\`, then \`sbx daemon restart\``);
    }
  });
  check(() => {
    // Scoped to one sandbox, a secret is not in ours.
    const { secrets, custom_secrets: custom } = ask(sbx, ["secret", "ls", "--global", "--json"], SecretList);
    const names = secrets.map((s) => s.name);
    for (const name of names.filter((n) => n !== "anthropic")) problems.push(`sbx holds a login for ${name}, which code in every sandbox could use: run \`sbx secret rm ${name}\`, or keep it to the sandbox that needs it`);
    if (custom.length > 0) problems.push("sbx holds a custom secret, which code in every sandbox could use: remove it, or keep it to the sandbox that needs it (`sbx secret ls`)");
    if (agent === "claude" && !names.includes("anthropic")) problems.push("sbx is not signed in to Claude: docs/build-agent.md says how, or give it an API key with `sbx secret set anthropic`");
  });
  check(() => {
    const open = networkRules(sbx).filter((r) => r.scope === "global" && r.decision === "allow").flatMap((r) => r.resources);
    if (open.length > 0) problems.push(`the machine's own sandbox policy lets every sandbox reach ${open.length} host(s), such as ${open[0]}, and no shorter list for one sandbox can undo that: run \`sbx policy reset\` and choose deny-all, or follow it with \`sbx policy init deny-all\``);
  });
  check(() => {
    // `sbx` lists the full name, registry first; `name:tag` is what one is saved and asked for by.
    const known = ask(sbx, ["template", "ls", "--json"], TemplateList).map((t) => `${t.repository}:${t.tag}`);
    if (!known.some((t) => t === template || t.endsWith(`/${template}`))) problems.push(`the template ${template}, which factory/config.json names, is not on this machine: docs/build-agent.md says how to make it`);
  });
  return problems;
}

/** Two repos on one machine can have the same issue number. The same job's next run gets the same name, so it finds what a killed one left. */
export function sandboxName(root: string, issue: number, role: SandboxRole): string {
  return `factory-${issue}-${role}-${createHash("sha256").update(path.resolve(root).toLowerCase()).digest("hex").slice(0, 8)}`;
}

/** What Claude Code needs to answer. The login itself is added on the way out, by sbx. */
const CLAUDE_HOSTS = ["api.anthropic.com:443", "platform.claude.com:443"];
const NPM_REGISTRY = "registry.npmjs.org:443";
const REGISTRY_HOSTS: Record<PackageManager["name"], string[]> = {
  npm: [NPM_REGISTRY], pnpm: [NPM_REGISTRY], yarn: [NPM_REGISTRY, "registry.yarnpkg.com:443", "repo.yarnpkg.com:443"],
};

/** Opens the wanted hosts and shuts any other that the agent's own kit opened. Throws when the result is not exactly that. */
function limitNetwork(sbx: SbxHost, name: string, wanted: string[]): void {
  const now = () => {
    const rules = networkRules(sbx, name);
    const of = (decision: string) => new Set(rules.filter((r) => r.decision === decision).flatMap((r) => r.resources));
    const denied = of("deny");
    return [...of("allow")].filter((host) => !denied.has(host));
  };
  const open = now();
  const surplus = open.filter((h) => !wanted.includes(h));
  const missing = wanted.filter((h) => !open.includes(h));
  if (surplus.length > 0) must(sbx, ["policy", "deny", "network", "--sandbox", name, surplus.join(",")]);
  if (missing.length > 0) must(sbx, ["policy", "allow", "network", "--sandbox", name, missing.join(",")]);
  const left = now().filter((h) => !wanted.includes(h));
  if (left.length > 0) throw new Error(`the sandbox can still reach ${left.join(", ")}, which is not on its list`);
}

const exists = (sbx: SbxHost, name: string): boolean => ask(sbx, ["ls", "--json"], z.array(z.object({ name: z.string() }))).some((s) => s.name === name);

/** Makes an empty sandbox, in place of one an earlier run of the same job left. Throws when it is not as asked, having removed what it made. */
export function openSandbox(sbx: SbxHost, spec: SandboxSpec): Sandbox {
  const { config } = spec;
  if (config === undefined) throw new Error('the branch\'s code runs in a sandbox only, and there is no "sandbox" in factory/config.json; docs/build-agent.md says what goes in it');
  const problems = readiness(sbx, spec.agent, config.template);
  if (problems.length > 0) throw new Error(`this machine cannot run the branch's code in a safe sandbox: ${problems.join("; ")}`);
  const name = sandboxName(spec.root, spec.issue, spec.role);
  if (exists(sbx, name)) must(sbx, ["rm", "--force", name]);
  try {
    // No path after the agent: with one, that folder would be mounted.
    must(sbx, ["--no-input", "create", "--name", name, "--template", config.template, "--pull", "never", "--memory", config.memory, "--skills", "off", "--static-mcp", "none", "--no-progress", spec.agent]);
    const { host_mounts: host, runtime_mounts: runtime } = ask(sbx, ["inspect", name, "--json"], Mounts);
    if (host.length + runtime.length > 0) throw new Error("the sandbox has a folder of this machine mounted, and it must have none");
    limitNetwork(sbx, name, [...new Set([...(spec.agent === "claude" ? CLAUDE_HOSTS : []), ...REGISTRY_HOSTS[spec.packageManager.name], ...config.allowHosts])]);
  } catch (e) {
    sbx.run(["rm", "--force", name]);
    throw new Error(`no sandbox: ${messageOf(e)}`, { cause: e });
  }

  const running: (() => void)[] = [];
  const exec: Sandbox["exec"] = (command, { input, cwd, timeoutMs } = {}) =>
    sbx.run(["exec", ...(input === undefined ? [] : ["-i"]), ...(cwd === undefined ? [] : ["-w", cwd]), name, ...command], { ...(input === undefined ? {} : { input }), ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  const part = (which: "head" | "tail", file: string, bytes: number): Buffer | null => {
    const r = exec(["sh", "-c", `[ -f "$1" ] || exit 44; ${which} -c "$2" "$1"`, "sh", file, String(bytes)]);
    if (r.status === 44) return null;
    if (r.status !== 0) throw new Error(`could not read ${file} in the sandbox: ${said(r)}`);
    return r.stdout;
  };
  return {
    name,
    exec,
    write: (file, data) => {
      const r = exec(["sh", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "sh", file], { input: data });
      if (r.status !== 0) throw new Error(`could not write ${file} in the sandbox: ${said(r)}`);
    },
    read: (file, limit) => {
      const bytes = part("head", file, limit + 1);
      if (bytes !== null && bytes.length > limit) throw new Error(`${file} in the sandbox is larger than ${limit} bytes, so it was not taken`);
      return bytes;
    },
    tail: (file, limit) => part("tail", file, limit),
    keepRunning: (command) => { running.push(sbx.detach(["exec", name, ...command])); },
    publish: (port, hostPort) => { must(sbx, ["port", "publish", name, `127.0.0.1:${hostPort}:${port}`]); },
    close: () => {
      for (const end of running.splice(0)) end();
      const r = sbx.run(["rm", "--force", name]);
      return r.status === 0 ? null : `the sandbox ${name} is still there: ${said(r)}; run \`sbx rm --force ${name}\``;
    },
  };
}

/** Removes the sandboxes a finished job's killed runs left. Returns the problems. A machine without `sbx` has none. */
export function removeSandboxes(sbx: SbxHost, root: string, issue: number): string[] {
  if (sbx.run(["version"]).status !== 0) return [];
  return ROLES.map((role) => sandboxName(root, issue, role)).flatMap((name) => {
    try {
      if (exists(sbx, name)) must(sbx, ["rm", "--force", name]);
      return [];
    } catch (e) {
      return [`the sandbox ${name} may still be there: ${messageOf(e)}`];
    }
  });
}
