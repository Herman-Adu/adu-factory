import { describe, expect, it } from "../test-kit.mjs";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseConfig, readConfig } from "./config.mjs";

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
      review: "copilot",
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
    expect(parseConfig(adu)).toEqual({ ...adu, review: "copilot" });
  });

  it.each([
    [{ base: "-x" }, /base/],
    [{ copy: "a" }, /copy/],
    [{ postSetup: [["npm"], "ci"] }, /postSetup/],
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

describe("readConfig", () => {
  it("names the file when it is missing or not JSON", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "config-"));
    const file = path.join(dir, "worktree.config.json");
    expect(() => readConfig(file)).toThrow(/^Error: worktree\.config\.json: ENOENT/);
    fs.writeFileSync(file, "{not json");
    expect(() => readConfig(file)).toThrow(/^Error: worktree\.config\.json: .*JSON/);
    fs.rmSync(dir, { recursive: true });
  });
});
