// The sandbox a branch's code runs in: what is refused before one is made, and what is checked of one before anything goes in.
// Against a stand-in `sbx`; the real one is proved by the live fixture job (docs/build-agent.md).
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SandboxConfigSchema } from "../src/schemas.ts";
import { npm, yarn4 } from "./package-managers.ts";
import { openSandbox, readiness, removeSandboxes, sandboxName, type SandboxSpec } from "../src/sandbox.ts";
import { fakeSbx } from "./fake-sbx.ts";

const spec = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  root: "/repo", issue: 7, role: "build", agent: "claude", packageManager: npm,
  config: SandboxConfigSchema.parse({ template: "t:v1", allowHosts: ["cdn.test:443"] }), ...over,
});
const NAME = sandboxName("/repo", 7, "build");

describe("readiness: what this machine must have before any branch code runs", () => {
  it("is nothing to report on a machine that is set up", () => assert.deepEqual(readiness(fakeSbx(), "claude", "t:v1"), []));

  it("names a missing or broken sbx, and asks it nothing more", () => {
    const sbx = fakeSbx();
    sbx.broken = () => true;
    const problems = readiness(sbx, "claude", "t:v1");
    assert.equal(problems.length, 1);
    assert.match(problems[0] ?? "", /sbx/);
  });

  it("refuses every way a GitHub login or the host's browser could be reached from inside, with the command that closes it", () => {
    const cases: [(s: ReturnType<typeof fakeSbx>) => void, RegExp][] = [
      [(s) => { s.settings["ssh.agentForwardingEnabled"] = true; }, /sbx settings set ssh\.agentForwardingEnabled false/],
      [(s) => { s.settings["browser.enabled"] = true; }, /sbx settings set browser\.enabled false/],
      [(s) => { delete s.settings["browser.enabled"]; }, /browser\.enabled/],
      [(s) => { s.secrets.push({ scope: "global", type: "service", name: "github" }); }, /sbx secret rm github/],
      [(s) => { s.customSecrets.push({ scope: "global", host: "example.test" }); }, /custom secret/],
      [(s) => { s.rules.push({ scope: "global", decision: "allow", resources: ["github.com:443"] }); }, /sbx policy init deny-all/],
    ];
    for (const [spoil, why] of cases) {
      const sbx = fakeSbx();
      spoil(sbx);
      const problems = readiness(sbx, "claude", "t:v1");
      assert.equal(problems.length, 1, JSON.stringify(problems));
      assert.match(problems[0] ?? "", why);
    }
  });

  it("names a template this machine does not have", () => {
    assert.match(readiness(fakeSbx(), "claude", "other:v1").join(), /template other:v1/);
  });

  it("asks for the Claude sign-in only where Claude runs", () => {
    const sbx = fakeSbx();
    sbx.secrets = [];
    assert.match(readiness(sbx, "claude", "t:v1").join(), /sbx secret set anthropic/);
    assert.deepEqual(readiness(sbx, "shell", "t:v1"), []);
  });

  it("refuses an answer it cannot read: a newer sbx may have changed what it prints", () => {
    const sbx = fakeSbx();
    const { run } = sbx;
    sbx.run = (args, opts) => (args[0] === "secret" ? { status: 0, stdout: Buffer.from("{}"), stderr: "", timedOut: false } : run(args, opts));
    assert.match(readiness(sbx, "claude", "t:v1").join(), /sbx secret ls/);
  });
});

describe("openSandbox", () => {
  it("makes none on a machine that is not ready, or for a repo that has not said which template", () => {
    const sbx = fakeSbx();
    sbx.settings["browser.enabled"] = true;
    assert.throws(() => openSandbox(sbx, spec()), /browser\.enabled/);
    assert.throws(() => openSandbox(fakeSbx(), spec({ config: undefined })), /"sandbox".*factory\/config\.json/);
    assert.ok(!sbx.calls.some((c) => c.includes("create")), sbx.calls.join("\n"));
  });

  it("gives it no path of the host, and takes it down when it has one mounted all the same", () => {
    const sbx = fakeSbx();
    openSandbox(sbx, spec());
    assert.match(sbx.calls.find((c) => c.includes("create")) ?? "", / claude$/, "no path after the agent, so nothing is mounted");
    const mounted = fakeSbx();
    mounted.mounts.push({ source: "C:/repo" });
    assert.throws(() => openSandbox(mounted, spec()), /mount/);
    assert.deepEqual(mounted.names(), []);
  });

  /** What is allowed and not denied, for a sandbox. */
  const reachable = (sbx: ReturnType<typeof fakeSbx>, name: string) => {
    const of = (d: string) => sbx.rules.filter((r) => r.scope === `sandbox:${name}` && r.decision === d).flatMap((r) => r.resources);
    return [...new Set(of("allow").filter((h) => !of("deny").includes(h)))].sort();
  };
  it("lets the builder reach Claude, the registry and what the config lists, and shuts what the agent's own kit adds", () => {
    const sbx = fakeSbx();
    openSandbox(sbx, spec());
    assert.deepEqual(reachable(sbx, NAME), ["api.anthropic.com:443", "cdn.test:443", "platform.claude.com:443", "registry.npmjs.org:443"]);
  });
  it("lets checks reach the registry and the config's list, and not Claude", () => {
    const sbx = fakeSbx();
    openSandbox(sbx, spec({ role: "gate", agent: "shell", packageManager: yarn4 }));
    assert.deepEqual(reachable(sbx, sandboxName("/repo", 7, "gate")), ["cdn.test:443", "registry.npmjs.org:443", "registry.yarnpkg.com:443", "repo.yarnpkg.com:443"]);
  });
  it("takes it down when a host it should not reach is still open", () => {
    const sbx = fakeSbx();
    const { run } = sbx;
    sbx.run = (args, opts) => (args[1] === "deny" ? { status: 0, stdout: Buffer.from(""), stderr: "", timedOut: false } : run(args, opts));
    assert.throws(() => openSandbox(sbx, spec()), /claude\.com:443/);
    assert.deepEqual(sbx.names(), []);
  });

  it("does not count a deny that is not in force", () => {
    const sbx = fakeSbx();
    const { run } = sbx;
    sbx.run = (args, opts) => {
      const r = run(args, opts);
      return args[0] === "policy" && args[1] === "ls" ? { ...r, stdout: Buffer.from(r.stdout.toString().replaceAll(/("decision":"deny"[^}]*"status":)"active"/g, '$1"pending"')) } : r;
    };
    assert.throws(() => openSandbox(sbx, spec()), /can still reach/);
  });

  it("takes the place of one a killed run left, and leaves other jobs' alone", () => {
    const sbx = fakeSbx();
    const old = openSandbox(sbx, spec());
    old.write("/home/agent/job/build.md", "STATUS: READY");
    openSandbox(sbx, spec({ issue: 8 }));
    const fresh = openSandbox(sbx, spec());
    assert.equal(fresh.read("/home/agent/job/build.md", 100), null);
    assert.equal(sbx.names().length, 2);
  });

  it("reads back what was written, byte for byte, and refuses a file over the limit", () => {
    const box = openSandbox(fakeSbx(), spec());
    const bytes = Buffer.from([0, 255, 10, 13, 137]);
    box.write("/home/agent/job/x.bin", bytes);
    assert.deepEqual(box.read("/home/agent/job/x.bin", 5), bytes);
    assert.throws(() => box.read("/home/agent/job/x.bin", 4), /larger than/);
  });

  it("names differ by repo, issue and role, and fit what sbx takes", () => {
    const names = [NAME, sandboxName("/other", 7, "build"), sandboxName("/repo", 8, "build"), sandboxName("/repo", 7, "gate")];
    assert.equal(new Set(names).size, 4);
    for (const n of names) assert.match(n, /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/);
  });
});

describe("removeSandboxes", () => {
  it("removes what a job left behind, no other job's, and has nothing to say on a machine without sbx", () => {
    const sbx = fakeSbx();
    openSandbox(sbx, spec());
    openSandbox(sbx, spec({ issue: 8 }));
    assert.deepEqual(removeSandboxes(sbx, "/repo", 7), []);
    assert.deepEqual(sbx.names(), [sandboxName("/repo", 8, "build")]);
    sbx.broken = () => true;
    assert.deepEqual(removeSandboxes(sbx, "/repo", 8), []);
  });
});

describe("the sandbox part of config.json", () => {
  const ok = (over: object) => SandboxConfigSchema.safeParse({ template: "t:v1", ...over }).success;
  it("takes hosts with a port and files inside the repo", () => {
    assert.ok(ok({ allowHosts: ["registry.npmjs.org:443", "*.docker.io:443", "**.example.co.uk:8443"], envFiles: [".env.test", "apps/web/.env.local"], memory: "8g" }));
  });
  it("refuses a list that is no list, and a file outside the repo", () => {
    for (const h of ["**", "**:443", "*:443", "*.com:443", "github.com", "10.0.0.0/8", "a.b:443,**:443"]) assert.ok(!ok({ allowHosts: [h] }), h);
    for (const f of ["../secrets.env", "/etc/passwd", "C:/x", "a/../../b", "a\\b", ""]) assert.ok(!ok({ envFiles: [f] }), f);
    assert.ok(!ok({ allowHost: [] }), "a misspelt key is not dropped in silence");
  });
});
