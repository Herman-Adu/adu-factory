// Retiring factory/worktree.json: removed when that loses nothing the project chose, else every difference is named.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseConfig } from "../../scripts/worktree/config.mjs";
import { retireWorktreeJson } from "../src/worktree-json.ts";

const devServer = { command: ["npm", "run", "dev"], port: 3000, health: "/", expect: 200 };
const chain = (over: object = {}) => parseConfig({ schemaVersion: 1, verify: { steps: ["test"] }, ...over });
const starter = { base: "main", copy: [".env.local", ".env"], postSetup: [["npm", "ci", "--prefer-offline"]], devServer: null };
const retire = (old: unknown, config = chain()) => retireWorktreeJson(typeof old === "string" ? old : JSON.stringify(old), config);

describe("retireWorktreeJson", () => {
  it("removes the unedited starter, whatever worktree.config.json says, and names what no longer applies", () => {
    const r = retire(starter, chain({ postSetup: starter.postSetup }));
    assert.equal(r.remove, true);
    assert.deepEqual(r.differences, ['"copy" is [".env.local",".env"], but worktree.config.json has []']);
  });

  it("removes one that says the same, a setting left at its default included", () => {
    assert.deepEqual(retire({ devServer, base: "main" }, chain({ devServer })), { remove: true, differences: [] });
    assert.deepEqual(retire({}), { remove: true, differences: [] });
  });

  it("keeps one that differs, and names each difference", () => {
    const r = retire({ base: "develop", copy: [".env"], devServer }, chain({ copy: [".env"] }));
    assert.equal(r.remove, false);
    assert.equal(r.differences.length, 2);
    assert.match(r.differences[0]!, /^"base" is "develop", but worktree\.config\.json has "main"$/);
    assert.match(r.differences[1]!, /^"devServer" is .*3000.*, but worktree\.config\.json has null$/);
  });

  it("keeps one with a key it never had, or that cannot be read", () => {
    assert.deepEqual(retire({ port: 3000 }), { remove: false, differences: ['"port" was never a setting of this file, so it had no effect'] });
    for (const bad of ["{not json", "[]", "null"]) assert.equal(retire(bad).remove, false, bad);
  });
});
