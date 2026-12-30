import { tempDir } from "../test-fixtures.mjs";
import { describe, expect, it } from "../test-kit.mjs";

import fs from "node:fs";
import path from "node:path";

import { checksLimitMs, parseConfig, readConfig } from "./config.mjs";

describe("parseConfig", () => {
  it("a repo listing only typecheck and test is a complete config", () => {
    const cfg = parseConfig({ schemaVersion: 1, verify: { steps: ["typecheck", "test"] } });
    expect(cfg.verify.steps).toEqual(["typecheck", "test"]);
  });

  it.each([undefined, 0, 2, "1"])("refuses schemaVersion %s, naming the supported one", (schemaVersion) => {
    expect(() => parseConfig({ schemaVersion, verify: { steps: ["test"] } })).toThrow(/schemaVersion.*1/);
  });

  it.each([undefined, {}, { steps: [] }, { steps: "test" }, { steps: [7] }, { steps: ["--ignore-scripts"] }, { steps: ["a b"] }, { steps: ["test", "test"] }])(
    "refuses verify %s",
    (verify) => {
      expect(() => parseConfig({ schemaVersion: 1, verify })).toThrow(/verify\.steps/);
    },
  );

  it("a minimal config gets the defaults the engine assumed before", () => {
    expect(parseConfig({ schemaVersion: 1, verify: { steps: ["test"] } })).toEqual({
      schemaVersion: 1,
      base: "main",
      copy: [],
      postSetup: [],
      devServer: null,
      devServers: null,
      environment: null,
      appPaths: null,
      review: "copilot",
      requiredChecks: ["verify", "conventions"],
      checksTimeoutMinutes: null,
      mergeMethodCommand: null,
      verify: { steps: ["test"], env: {} },
    });
  });

  it("adu-dev's whole config shape parses, its forced env included", () => {
    const adu = {
      schemaVersion: 1,
      base: "main",
      copy: [".env.local", ".env"],
      postSetup: [["npm", "ci", "--prefer-offline"]],
      devServer: { command: ["npm", "run", "dev"], port: 3000, health: "/", expect: 200 },
      verify: {
        steps: ["typecheck", "lint", "test", "house-rules", "skills:check", "build", "boot-check"],
        env: { CONTENT_SOURCE: "local" },
      },
    };
    expect(parseConfig(adu)).toEqual({ ...adu, devServers: null, environment: null, appPaths: null, review: "copilot", requiredChecks: ["verify", "conventions"], checksTimeoutMinutes: null, mergeMethodCommand: null });
  });

  it.each([
    [{ base: "-x" }, /base/],
    [{ copy: "a" }, /copy/],
    [{ postSetup: [["npm"], "ci"] }, /postSetup/],
    [{ mergeMethodCommand: "node method.mjs" }, /"mergeMethodCommand" must be a command array/],
    [{ mergeMethodCommand: [] }, /"mergeMethodCommand" must be a command array/],
    [{ devServer: { command: ["x"], port: "3000" } }, /devServer/],
    [{ devServer: { command: ["x"], port: 3000, health: "healthz" } }, /devServer/],
    [{ verify: { steps: ["test"], env: { A: 1 } } }, /verify\.env/],
  ])("refuses a malformed field: %s", ([patch, re]) => {
    const raw = { schemaVersion: 1, verify: { steps: ["test"] }, ...patch };
    expect(() => parseConfig(raw)).toThrow(re);
  });

  it.each([
    [{ devserver: null }, /unknown key "devserver"/],
    [{ devServer: { command: ["x"], port: 3000, helth: "/" } }, /unknown key "devServer\.helth"/],
    [{ verify: { steps: ["test"], step: "x" } }, /unknown key "verify\.step"/],
    [{ a: 1, b: 2 }, /unknown keys "a", "b"/],
  ])("refuses a key it does not know, by name: %s", ([patch, re]) => {
    const raw = { schemaVersion: 1, verify: { steps: ["test"] }, ...patch };
    expect(() => parseConfig(raw)).toThrow(re);
  });

  it("accepts colon-named scripts, which npm uses for namespacing", () => {
    expect(parseConfig({ schemaVersion: 1, verify: { steps: ["skills:check"] } }).verify.steps).toEqual(["skills:check"]);
  });
});

describe("parseConfig merge method command", () => {
  it("is kept as written", () => {
    expect(parseConfig({ schemaVersion: 1, mergeMethodCommand: ["node", "x.mjs"], verify: { steps: ["test"] } }).mergeMethodCommand).toEqual(["node", "x.mjs"]);
  });
});

describe("parseConfig review mode", () => {
  const cfg = (review) => parseConfig({ schemaVersion: 1, review, verify: { steps: ["test"] } });

  it("defaults to copilot, so installed repos keep today's behaviour", () => {
    expect(cfg(undefined).review).toBe("copilot");
  });

  it.each(["copilot", "local"])("accepts %s", (mode) => {
    expect(cfg(mode).review).toBe(mode);
  });

  it.each(["Local", "none", "", true, null])("refuses %s", (mode) => {
    expect(() => cfg(mode)).toThrow(/"review" must be one of/);
  });
});

describe("parseConfig required checks", () => {
  const cfg = (over) => parseConfig({ schemaVersion: 1, verify: { steps: ["test"] }, ...over });

  it("takes the names as GitHub shows them, and none at all", () => {
    expect(cfg({ requiredChecks: ["Verify", "Build / web"] }).requiredChecks).toEqual(["Verify", "Build / web"]);
    expect(cfg({ requiredChecks: [] }).requiredChecks).toEqual([]);
  });

  it.each(["verify", [""], [" verify"], [7], ["a", "a"], null])("refuses requiredChecks %s", (requiredChecks) => {
    expect(() => cfg({ requiredChecks })).toThrow(/"requiredChecks"/);
  });

  it("takes a time limit in whole minutes", () => {
    expect(cfg({ checksTimeoutMinutes: 45 }).checksTimeoutMinutes).toBe(45);
    expect([checksLimitMs(cfg({ checksTimeoutMinutes: 45 }), 7), checksLimitMs(cfg({}), 7)]).toEqual([2_700_000, 7]);
  });

  it.each([0, -1, 1.5, "20", null])("refuses checksTimeoutMinutes %s", (checksTimeoutMinutes) => {
    expect(() => cfg({ checksTimeoutMinutes })).toThrow(/"checksTimeoutMinutes"/);
  });
});

describe("parseConfig devServers", () => {
  const cfg = (over) => parseConfig({ schemaVersion: 1, verify: { steps: ["test"] }, ...over });
  const web = { name: "web", port: 3000 };
  const api = { name: "api", port: 1337, health: "/_health", expect: 204 };

  it("takes one command with several services, with the defaults a devServer has", () => {
    expect(cfg({ devServers: { command: ["pnpm", "dev"], services: [web, api] } }).devServers).toEqual({
      command: ["pnpm", "dev"],
      services: [{ name: "web", port: 3000, health: "/", expect: 200 }, api],
    });
  });

  it("takes {port} for one service and {port:<name>} for several", () => {
    expect(cfg({ devServers: { command: ["x", "{port}"], services: [web] } }).devServers.command).toEqual(["x", "{port}"]);
    expect(cfg({ devServers: { command: ["x", "{port:web}", "{port:api}"], services: [web, api] } }).devServers.command).toEqual(["x", "{port:web}", "{port:api}"]);
  });

  it.each([
    [{ command: "pnpm dev", services: [web] }, /"devServers" needs a command array/],
    [{ command: ["x"], services: [] }, /"devServers" needs .* at least one service/],
    [{ command: ["x"], services: [{ port: 3000 }] }, /"devServers\.services" .*name/],
    [{ command: ["x"], services: [{ name: "a b", port: 3000 }] }, /"devServers\.services" .*name/],
    [{ command: ["x"], services: [{ name: "web", port: 70000 }] }, /service "web" .*port/],
    [{ command: ["x"], services: [{ ...web, health: "http://localhost:3000/" }] }, /service "web" .*health/],
    [{ command: ["x"], services: [web, { ...api, name: "web" }] }, /two services named "web"/],
    [{ command: ["x"], services: [web, { ...api, port: 3000 }] }, /"web" and "api" .*port 3000/],
    [{ command: ["x"], services: [{ ...web, helth: "/" }] }, /unknown key "devServers\.services\.helth"/],
    [{ command: ["x"], services: [web], port: 1 }, /unknown key "devServers\.port"/],
    [{ command: ["x", "{port}"], services: [web, api] }, /\{port\} .*several.*\{port:web\}/],
    [{ command: ["x", "{port:db}"], services: [web, api] }, /\{port:db\} .*no service "db"/],
  ])("refuses a malformed devServers: %s", ([devServers, re]) => {
    expect(() => cfg({ devServers })).toThrow(re);
  });

  it("refuses devServer and devServers together", () => {
    expect(() => cfg({ devServer: { command: ["x"], port: 3000 }, devServers: { command: ["x"], services: [web] } })).toThrow(/"devServer" and "devServers"/);
  });
});

describe("parseConfig environment", () => {
  const cfg = (environment) => parseConfig({ schemaVersion: 1, verify: { steps: ["test"] }, environment });
  const all = { start: ["pnpm", "up"], stop: ["pnpm", "down"], status: ["pnpm", "status"] };

  it("takes the repo's own three commands", () => {
    expect(cfg(all).environment).toEqual({ ...all, paths: [] });
    expect(cfg({ ...all, paths: ["docker/**"] }).environment.paths).toEqual(["docker/**"]);
  });

  it.each(["start", "stop", "status"])("refuses one without %s: the engine cannot then manage it", (key) => {
    expect(() => cfg({ ...all, [key]: undefined })).toThrow(new RegExp(`"environment\\.${key}"`));
  });

  it("refuses a command that is a string, and a key it does not know", () => {
    expect(() => cfg({ ...all, stop: "pnpm down" })).toThrow(/"environment\.stop"/);
    expect(() => cfg({ ...all, restart: ["x"] })).toThrow(/unknown key "environment\.restart"/);
  });
});

describe("readConfig", () => {
  it("names the file when it is missing or not JSON", () => {
    const dir = tempDir("config-");
    const file = path.join(dir, "worktree.config.json");
    expect(() => readConfig(file)).toThrow(/^Error: worktree\.config\.json: ENOENT/);
    fs.writeFileSync(file, "{not json");
    expect(() => readConfig(file)).toThrow(/^Error: worktree\.config\.json: .*JSON/);
  });
});

describe("parseConfig appPaths", () => {
  const cfg = (over) => parseConfig({ schemaVersion: 1, verify: { steps: ["test"] }, ...over });

  it("takes the patterns, a folder named in brackets too", () => {
    expect(cfg({ appPaths: ["apps/**", "src/[slug]/page.tsx"] }).appPaths).toEqual(["apps/**", "src/[slug]/page.tsx"]);
  });

  // Each would match no file git names, so the check it is for would never speak.
  it.each([[], "apps/**", [7], [""], ["/apps/**"], ["./apps/**"], ["!apps/**"], ["apps\\**"], ["{apps,packages}/**"], ["apps/"], ["apps//web/**"], ["../web/**"]])("refuses %s", (paths) => {
    expect(() => cfg({ appPaths: paths })).toThrow(/"appPaths"/);
    expect(() => cfg({ environment: { start: ["a"], stop: ["b"], status: ["c"], paths } })).toThrow(/"environment\.paths"/);
  });
});
