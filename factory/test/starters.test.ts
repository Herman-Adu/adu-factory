// The starters that hold package manager commands, from the template's real files.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { parseConfig } from "../../scripts/worktree/config.mjs";
import { packageManagerOf } from "../../scripts/worktree/package-manager.mjs";
import { ChecksSchema } from "../src/schemas.ts";
import { checksStarter, worktreeConfigStarter } from "../src/starters.ts";

const template = path.resolve(import.meta.dirname, "../..");
const configText = fs.readFileSync(path.join(template, "chain/templates/worktree.config.json"), "utf8");
const checksText = fs.readFileSync(path.join(template, "factory/checks.json"), "utf8");
const usedBy = (files: Record<string, string>) => packageManagerOf((rel) => files[rel] ?? null);

describe("starters", () => {
  it("an npm repo gets the template's files byte for byte", () => {
    assert.equal(worktreeConfigStarter(configText, usedBy({})), configText);
    assert.equal(checksStarter(checksText, usedBy({})), checksText);
  });

  for (const [name, files, install, run] of [
    ["pnpm", { "pnpm-lock.yaml": "" }, ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"], "pnpm run"],
    ["yarn 1", { "yarn.lock": "" }, ["yarn", "install", "--frozen-lockfile", "--prefer-offline"], "yarn run"],
    ["yarn 4", { "yarn.lock": "__metadata:\n" }, ["yarn", "install", "--immutable"], "yarn run"],
  ] as const) {
    it(`a ${name} repo gets its own commands, and nothing else changes`, () => {
      const pm = usedBy(files);
      assert.deepEqual(parseConfig(JSON.parse(worktreeConfigStarter(configText, pm))), { ...parseConfig(JSON.parse(configText)), postSetup: [install] });
      const [ours, theirs] = [checksText, checksStarter(checksText, pm)].map((t) => ChecksSchema.parse(JSON.parse(t)));
      assert.deepEqual(theirs!.checks.map((c) => c.command), [`${run} typecheck`, `${run} test`]);
      assert.deepEqual(theirs!.checks.map((c) => ({ ...c, command: "" })), ours!.checks.map((c) => ({ ...c, command: "" })));
    });
  }
});
