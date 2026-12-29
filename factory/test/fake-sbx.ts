// A stand-in for Docker Sandboxes' `sbx`. A sandbox is a temp folder, and what is run in one runs here, in that folder, with
// `/home/agent` meaning the folder: so git and node are real, and only the wall round them is not.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { killTree } from "../../chain/worktree/proc.mjs";
import { readServers } from "../../chain/worktree/servers.mjs";
import { EXIT_WITH_TEST, tempDir } from "../../chain/test-fixtures.mjs";
import type { SbxHost, SbxResult } from "../src/sandbox.ts";

const HOME = "/home/agent";
const CLAUDE_KIT = ["api.anthropic.com:443", "platform.claude.com:443", "claude.com:443", "deb.debian.org:80"];

interface Rule { decision: "allow" | "deny"; resources: string[]; scope: string }
interface Box { dir: string; stop: (() => void)[] }

export interface FakeSbx extends SbxHost {
  /** Every call, its arguments joined by a space. */
  calls: string[];
  /** The folder a sandbox is, while it exists. */
  dirOf: (name: string) => string;
  names: () => string[];
  settings: Record<string, unknown>;
  secrets: { scope: string; type: string; name: string }[];
  customSecrets: unknown[];
  rules: Rule[];
  mounts: unknown[];
  /** Answers a call instead of the stand-in when it returns something. `inner` is what an `exec` runs, `dir` the sandbox's folder. */
  on: (inner: string[], dir: string, input: string) => { status?: number | null; stdout?: string; stderr?: string; timedOut?: boolean } | undefined;
  /** Makes a command of sbx itself fail. */
  broken: (command: string) => boolean;
}

export function fakeSbx(): FakeSbx {
  const boxes = new Map<string, Box>();
  const result = (over: { status?: number | null; stdout?: string | Buffer; stderr?: string; timedOut?: boolean } = {}): SbxResult =>
    ({ status: over.status === undefined ? 0 : over.status, stdout: Buffer.from(over.stdout ?? ""), stderr: over.stderr ?? "", timedOut: over.timedOut ?? false });
  const json = (value: unknown) => result({ stdout: JSON.stringify(value) });
  const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1] as string;

  /** `exec`'s own flags, the sandbox, and what is run in it. */
  function parseExec(args: string[]) {
    let cwd = "workspace";
    let i = 1;
    for (; args[i]?.startsWith("-"); i++) if (args[i] === "-w") cwd = path.posix.relative(HOME, args[++i] as string);
    const box = boxes.get(args[i] as string);
    return { box, cwd, inner: args.slice(i + 1) };
  }
  const local = (dir: string) => (word: string) => word.replaceAll(HOME, dir.replaceAll("\\", "/"));

  const fake: FakeSbx = {
    calls: [], settings: { "ssh.agentForwardingEnabled": false, "browser.enabled": false }, secrets: [{ scope: "global", type: "service", name: "anthropic" }], customSecrets: [],
    rules: [], mounts: [], on: () => undefined, broken: () => false,
    dirOf: (name) => (boxes.get(name) as Box).dir,
    names: () => [...boxes.keys()],
    detach: (args) => {
      const { box, inner } = parseExec(args);
      if (box === undefined || inner[0] === "sleep") return () => {};
      const child = spawn(inner[0] as string, inner.slice(1), { stdio: "ignore" });
      return () => { child.kill(); };
    },
    run: (args, opts = {}) => {
      fake.calls.push(args.join(" "));
      const command = args.find((a) => !a.startsWith("--")) as string;
      if (fake.broken(args.join(" "))) return result({ status: 1, stderr: `${command} broke` });
      switch (command) {
        case "version": return result({ stdout: "sbx version v0" });
        case "settings": return json(Object.entries(fake.settings).map(([key, value]) => ({ key, value })));
        case "secret": return json({ secrets: fake.secrets, custom_secrets: fake.customSecrets });
        case "template": return json([{ repository: "docker.io/library/t", tag: "v1" }, { repository: "docker.io/library/adu-factory-node26", tag: "v1" }]);
        case "ls": return json([...boxes.keys()].map((name) => ({ name })));
        case "inspect": return json({ host_mounts: fake.mounts, runtime_mounts: [] });
        case "rm": {
          const box = boxes.get(args.at(-1) as string);
          boxes.delete(args.at(-1) as string);
          if (box !== undefined) end(box);
          return result();
        }
        case "create": {
          const name = after(args, "--name");
          const dir = fs.realpathSync.native(tempDir("fake-sandbox-"));
          fs.mkdirSync(path.join(dir, "workspace"));
          boxes.set(name, { dir, stop: [] });
          if (args.at(-1) === "claude") fake.rules.push({ decision: "allow", resources: CLAUDE_KIT, scope: `sandbox:${name}` });
          return result();
        }
        case "policy": {
          if (args[1] === "ls") {
            const name = args[2]?.startsWith("--") ? undefined : args[2];
            const rules = fake.rules.filter((r) => r.scope === "global" || r.scope === `sandbox:${name}`);
            return json({ rules: [...rules.map((r) => ({ ...r, resource_type: "network", status: "active" })), { decision: "allow", resources: ["**"], scope: "global", resource_type: "filesystem:read", status: "active" }, { decision: "deny", resources: ["**"], scope: "global", resource_type: "network", status: "active" }] });
          }
          fake.rules.push({ decision: args[1] as "allow" | "deny", resources: (args.at(-1) as string).split(","), scope: `sandbox:${after(args, "--sandbox")}` });
          return result();
        }
        case "port": {
          const [, here, there] = (args[3] as string).split(":");
          const relay = spawn(process.execPath, ["-e", `require("net").createServer((a) => { const b = require("net").connect(${there}, "127.0.0.1"); a.on("error", () => b.destroy()); b.on("error", () => a.destroy()); a.pipe(b).pipe(a); }).listen(${here}, "127.0.0.1");${EXIT_WITH_TEST}`], { stdio: "ignore" });
          (boxes.get(args[2] as string) as Box).stop.push(() => { relay.kill(); });
          return result();
        }
        case "exec": {
          const { box, cwd, inner } = parseExec(args);
          if (box === undefined) return result({ status: 125, stderr: "not found" });
          const input = opts.input ?? "";
          const said = fake.on(inner, box.dir, input.toString());
          if (said !== undefined) return result(said);
          return exec(box.dir, cwd, inner.map(local(box.dir)), input);
        }
        default: throw new Error(`fake sbx has no ${command}`);
      }
    },
  };

  /** What still runs in a sandbox ends with it: here, the dev server the engine has on record. */
  function end(box: Box): void {
    for (const stop of box.stop) stop();
    for (const { pid } of readServers(path.join(box.dir, "workspace"))) killTree(pid);
  }

  function exec(dir: string, cwd: string, words: string[], input: string | Buffer): SbxResult {
    if (words[0] === "timeout") return exec(dir, cwd, words.slice(4), input); // timeout -k <grace> <limit>
    const at = path.join(dir, cwd);
    // The two shell lines sandbox.ts moves files with; Windows has no `sh` to be sure of.
    if (words[0] === "sh" && words[2]?.includes("cat >")) {
      const file = words[4] as string;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, input);
      return result();
    }
    if (words[0] === "sh" && / -c "\$2"/.test(words[2] ?? "")) {
      if (!fs.existsSync(words[4] as string)) return result({ status: 44 });
      const bytes = fs.readFileSync(words[4] as string);
      const n = Number(words[5]);
      return result({ stdout: words[2]?.includes("tail") ? bytes.subarray(-n) : bytes.subarray(0, n) });
    }
    const [cmd, args, shell] = words[0] === "sh" ? [words[2] as string, [], true] as const : [words[0] as string, words.slice(1), false] as const;
    // Into files and not pipes: a server that a command leaves running can hold a pipe open, and the call would then never end.
    const [out, err] = ["out", "err"].map((n) => path.join(dir, `.exec-${n}`)) as [string, string];
    const fds = [out, err].map((f) => fs.openSync(f, "w")) as [number, number];
    try {
      const p = spawnSync(cmd, args, { cwd: at, input, shell, stdio: ["pipe", ...fds], timeout: 60_000 });
      return result({ status: p.status, stdout: fs.readFileSync(out), stderr: p.error ? String(p.error) : fs.readFileSync(err, "utf8") });
    } finally {
      for (const fd of fds) fs.closeSync(fd);
    }
  }
  return fake;
}
