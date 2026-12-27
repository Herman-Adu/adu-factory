// The starters that hold package manager commands, from the template's real files.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { parseConfig } from "../../scripts/worktree/config.mjs";
import { ChecksSchema, ConfigSchema } from "../src/schemas.ts";
import { checksStarter, configStarter, worktreeConfigStarter } from "../src/starters.ts";
import { npm, pnpm, yarn1, yarn4 } from "./package-managers.ts";

const template = path.resolve(import.meta.dirname, "../..");
const configText = fs.readFileSync(path.join(template, "chain/templates/worktree.config.json"), "utf8");
const checksText = fs.readFileSync(path.join(template, "factory/checks.json"), "utf8");

describe("starters", () => {
  it("an npm repo gets the template's files byte for byte", () => {
    assert.equal(worktreeConfigStarter(configText, npm), configText);
    assert.equal(checksStarter(checksText, npm, { typecheck: "tsc", test: "node --test" }), checksText);
  });

  for (const [name, pm, install, run] of [
    ["pnpm", pnpm, ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"], "pnpm run"],
    ["yarn 1", yarn1, ["yarn", "install", "--frozen-lockfile", "--prefer-offline"], "yarn run"],
    ["yarn 4", yarn4, ["yarn", "install", "--immutable"], "yarn run"],
  ] as const) {
    it(`a ${name} repo gets its own commands, and nothing else changes`, () => {
      assert.deepEqual(parseConfig(JSON.parse(worktreeConfigStarter(configText, pm))), { ...parseConfig(JSON.parse(configText)), postSetup: [install] });
      const [ours, theirs] = [checksText, checksStarter(checksText, pm, { typecheck: "tsc", test: "node --test" })].map((t) => ChecksSchema.parse(JSON.parse(t)));
      assert.deepEqual(theirs!.checks.map((c) => c.command), [`${run} typecheck`, `${run} test`]);
      assert.deepEqual(theirs!.checks.map((c) => ({ ...c, command: "" })), ours!.checks.map((c) => ({ ...c, command: "" })));
    });
  }

  it("the steps and checks are the scripts the repo has, in one order, and `npm init`'s failing test is none", () => {
    const scripts = { build: "next build", "check-types": "tsc", lint: "eslint .", test: 'echo "Error: no test specified" && exit 1', dev: "next dev" };
    assert.deepEqual(parseConfig(JSON.parse(worktreeConfigStarter(configText, pnpm, scripts))).verify.steps, ["check-types", "lint", "build"]);
    const { checks } = ChecksSchema.parse(JSON.parse(checksStarter(checksText, pnpm, scripts)));
    assert.deepEqual(checks.map((c) => c.command), ["pnpm run check-types", "pnpm run lint", "pnpm run build"]);
    assert.deepEqual(checks.map((c) => c.timeoutSeconds), [120, 300, 600]);
    assert.ok(checks.every((c) => c.runsTests === undefined));
  });
  it("a repo with no test script gets the starter's checks, none marked as the tests", () => {
    for (const scripts of [{}, { dev: "vite" }, { test: 'echo "Error: no test specified" && exit 1' }] as Array<Record<string, string>>) {
      for (const [pm, commands] of [[npm, ["npm run typecheck", "npm test"]], [pnpm, ["pnpm run typecheck", "pnpm run test"]]] as const) {
        const { checks } = ChecksSchema.parse(JSON.parse(checksStarter(checksText, pm, scripts)));
        assert.deepEqual(checks.map((c) => [c.name, c.command, c.runsTests]), [["typecheck", commands[0], undefined], ["test", commands[1], undefined]]);
      }
    }
  });
  it("the test check, and only that one, is marked as the tests: in the template's file and in a repo's own", () => {
    const marked = (text: string) => ChecksSchema.parse(JSON.parse(text)).checks.filter((c) => c.runsTests).map((c) => c.name);
    assert.deepEqual(marked(checksText), ["test"]);
    assert.deepEqual(marked(checksStarter(checksText, pnpm, { typecheck: "tsc", test: "vitest run" })), ["test"]);
    assert.deepEqual(marked(checksStarter(checksText, npm, { lint: "eslint .", test: "vitest run", build: "vite build" })), ["test"]);
  });
  it("an npm repo with the starter's own scripts, or none of them, still gets the files byte for byte", () => {
    for (const scripts of [{ test: "node --test", typecheck: "tsc" }, { dev: "vite" }] as Array<Record<string, string>>) {
      assert.equal(worktreeConfigStarter(configText, npm, scripts), configText);
    }
    assert.equal(checksStarter(checksText, npm, { test: "node --test", typecheck: "tsc" }), checksText);
  });

  describe("factory/config.json", () => {
    const text = fs.readFileSync(path.join(template, "factory/config.json"), "utf8");
    it("names no framework by default", () => {
      assert.doesNotMatch(text, /strapi|contentful|sanity|next|react/i);
      assert.equal(configStarter(text, new Set(["next", "zod"])), text);
    });
    it("a repo with Strapi gets its schema and content by name, with the schema's floor, reviewer and one-at-a-time rule", () => {
      const own = ConfigSchema.parse(JSON.parse(configStarter(text, new Set(["@strapi/strapi"]))));
      assert.deepEqual(own.surfaces, ["contract", "ui", "strapi-schema", "strapi-content", "security", "content", "infra", "docs"]);
      assert.deepEqual(own.exclusiveSurfaces, ["strapi-schema"]);
      assert.equal(own.riskFloor["strapi-schema"], "high");
      assert.deepEqual(own.routing.bySurface["strapi-schema"], ["reviewer-schema"]);
    });
  });
});
