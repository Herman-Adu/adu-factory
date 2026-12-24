// The starters that hold package manager commands, from the template's real files.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { parseConfig } from "../../scripts/worktree/config.mjs";
import { ChecksSchema } from "../src/schemas.ts";
import { checksStarter, worktreeConfigStarter } from "../src/starters.ts";
import { npm, pnpm, yarn1, yarn4 } from "./package-managers.ts";

const template = path.resolve(import.meta.dirname, "../..");
const configText = fs.readFileSync(path.join(template, "chain/templates/worktree.config.json"), "utf8");
const checksText = fs.readFileSync(path.join(template, "factory/checks.json"), "utf8");

describe("starters", () => {
  it("an npm repo gets the template's files byte for byte", () => {
    assert.equal(worktreeConfigStarter(configText, npm), configText);
    assert.equal(checksStarter(checksText, npm), checksText);
  });

  for (const [name, pm, install, run] of [
    ["pnpm", pnpm, ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"], "pnpm run"],
    ["yarn 1", yarn1, ["yarn", "install", "--frozen-lockfile", "--prefer-offline"], "yarn run"],
    ["yarn 4", yarn4, ["yarn", "install", "--immutable"], "yarn run"],
  ] as const) {
    it(`a ${name} repo gets its own commands, and nothing else changes`, () => {
      assert.deepEqual(parseConfig(JSON.parse(worktreeConfigStarter(configText, pm))), { ...parseConfig(JSON.parse(configText)), postSetup: [install] });
      const [ours, theirs] = [checksText, checksStarter(checksText, pm)].map((t) => ChecksSchema.parse(JSON.parse(t)));
      assert.deepEqual(theirs!.checks.map((c) => c.command), [`${run} typecheck`, `${run} test`]);
      assert.deepEqual(theirs!.checks.map((c) => ({ ...c, command: "" })), ours!.checks.map((c) => ({ ...c, command: "" })));
    });
  }
});
