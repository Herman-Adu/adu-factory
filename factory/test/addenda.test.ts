// Project addenda: text a project adds to a pinned agent's prompt, kept in its own files and hashed on its own in the lock.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import { ADDENDA_DIR, hashAddenda, loadProjectAgents, pinAddenda } from "../src/addenda.ts";
import { hashDrift, loadAgents } from "../src/agents.ts";
import { FactoryLockSchema } from "../src/schemas.ts";

const agentsDir = path.join(import.meta.dirname, "../agents");
const pinned = (name: string) => loadAgents(agentsDir).find((a) => a.name === name)!.prompt;
const RULE = "- Any change to the booking calendar.";

function project(addenda: Record<string, string> = {}): string {
  const root = tempDir("addenda-");
  fs.cpSync(agentsDir, path.join(root, "factory/agents"), { recursive: true });
  for (const [f, text] of Object.entries(addenda)) put(root, f, text);
  return root;
}
function put(root: string, file: string, text: string): void {
  fs.mkdirSync(path.join(root, ADDENDA_DIR), { recursive: true });
  fs.writeFileSync(path.join(root, ADDENDA_DIR, file), text);
}
const promptOf = (root: string, name: string) => loadProjectAgents(root).find((a) => a.name === name)!.prompt;

describe("loadProjectAgents", () => {
  it("appends an addendum to its own agent, after the whole pinned prompt, and to no other", () => {
    const root = project({ "approver.addendum.md": `${RULE}\r\n` });
    const prompt = promptOf(root, "approver");
    assert.ok(prompt.startsWith(pinned("approver")), "the pinned text is unchanged");
    assert.ok(prompt.endsWith(`\n${RULE}`));
    assert.match(prompt.slice(pinned("approver").length), /adds to the rules above and never relaxes/);
    assert.equal(promptOf(root, "builder"), pinned("builder"));
  });
  it("without addenda the agents are the pinned ones", () => {
    assert.deepEqual(loadProjectAgents(project()), loadAgents(agentsDir));
    assert.deepEqual(loadProjectAgents(project({ "README.md": "notes" })), loadAgents(agentsDir));
  });
  it("refuses a file that would be dropped silently: a wrong name, an unknown agent, no text", () => {
    assert.throws(() => loadProjectAgents(project({ "approver.md": RULE })), /approver\.md: .*<agent>\.addendum\.md/);
    assert.throws(() => loadProjectAgents(project({ "aprover.addendum.md": RULE })), /aprover\.addendum\.md: no agent named "aprover"/);
    assert.throws(() => loadProjectAgents(project({ "approver.addendum.md": " \n" })), /approver\.addendum\.md: is empty/);
  });
});

describe("pinning addenda", () => {
  it("hashes ignore line endings, and the README is not hashed", () => {
    const a = hashAddenda(project({ "approver.addendum.md": "a\nb\n", "README.md": "notes" }));
    assert.deepEqual(a, hashAddenda(project({ "approver.addendum.md": "a\r\nb\r\n" })));
    assert.deepEqual(Object.keys(a), ["approver.addendum.md"]);
    assert.deepEqual(hashAddenda(project()), {});
  });
  it("drift: changed, missing and unrecorded addenda are each reported", () => {
    const root = project({ "approver.addendum.md": RULE, "builder.addendum.md": "x" });
    const locked = hashAddenda(root);
    assert.deepEqual(hashDrift(hashAddenda(root), locked, "changed since it was pinned"), []);
    put(root, "approver.addendum.md", "nothing to see");
    fs.rmSync(path.join(root, ADDENDA_DIR, "builder.addendum.md"));
    put(root, "intake.addendum.md", "y");
    const out = hashDrift(hashAddenda(root), locked, "changed since it was pinned").join("\n");
    assert.match(out, /approver\.addendum\.md: changed since/);
    assert.match(out, /builder\.addendum\.md: recorded in the lock but missing/);
    assert.match(out, /intake\.addendum\.md: on disk but not in the lock/);
  });
  it("pin records the addenda in the lock and leaves everything else in it as it was", () => {
    const root = project({ "approver.addendum.md": RULE });
    const lock = { schemaVersion: 1, template: "o/t", sha: "abc", installedAt: "x", agents: { "a.agent.md": "ff" }, future: 1 };
    const file = path.join(root, "factory.lock.json");
    fs.writeFileSync(file, JSON.stringify(lock));
    pinAddenda(root);
    const after = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(after, { ...lock, addenda: hashAddenda(root) });
    assert.deepEqual(FactoryLockSchema.parse(after).addenda, hashAddenda(root));
  });
  it("pin refuses a lock that records no agents: the doctor could not accept what it pinned", () => {
    const root = project({ "approver.addendum.md": RULE });
    fs.writeFileSync(path.join(root, "factory.lock.json"), JSON.stringify({ schemaVersion: 1, template: "o/t", sha: "abc", installedAt: "x" }));
    assert.throws(() => pinAddenda(root), /records no agents.*install/);
  });
  it("pin refuses an unusable addendum, and a repo with no lock", () => {
    assert.throws(() => pinAddenda(project({ "approver.addendum.md": RULE })), /factory\.lock\.json/);
    const root = project({ "nobody.addendum.md": RULE });
    const file = path.join(root, "factory.lock.json");
    fs.writeFileSync(file, "{}");
    assert.throws(() => pinAddenda(root), /no agent named "nobody"/);
    assert.equal(fs.readFileSync(file, "utf8"), "{}");
  });
});
