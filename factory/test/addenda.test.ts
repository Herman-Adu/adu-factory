// Project addenda: text a project adds to a pinned agent's prompt, kept in its own files and hashed in a record of its own.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import { ADDENDA_DIR, ADDENDA_RECORD, hashAddenda, loadProjectAgents, pinAddenda, recordedDrift } from "../src/addenda.ts";
import { loadAgents } from "../src/agents.ts";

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
  const LOCK = "factory.lock.json";
  const locked = (addenda: Record<string, string>, extra: object = {}) => {
    const root = project(addenda);
    fs.writeFileSync(path.join(root, LOCK), JSON.stringify({ schemaVersion: 1, template: "o/t", sha: "abc", installedAt: "x", agents: { "a.agent.md": "ff" }, ...extra }));
    return root;
  };
  const record = (root: string) => fs.readFileSync(path.join(root, ADDENDA_RECORD), "utf8");
  // sha256 of RULE, from outside the code under test.
  const RULE_SHA = createHash("sha256").update(RULE).digest("hex");

  it("pin writes the project's own record and leaves the lock's bytes alone", () => {
    const root = locked({ "approver.addendum.md": RULE });
    const before = fs.readFileSync(path.join(root, LOCK), "utf8");
    assert.deepEqual(pinAddenda(root), { files: ["approver.addendum.md"], drift: [`approver.addendum.md: on disk but not in ${ADDENDA_RECORD}`], written: true });
    assert.equal(fs.readFileSync(path.join(root, LOCK), "utf8"), before);
    assert.deepEqual(JSON.parse(record(root)), { schemaVersion: 1, addenda: { "approver.addendum.md": RULE_SHA } });
    assert.deepEqual(recordedDrift(root), []);
    assert.doesNotThrow(() => loadProjectAgents(root), "the record is not taken for an addendum");
  });
  it("a second pin writes nothing, also when the record was reformatted", () => {
    const root = locked({ "approver.addendum.md": RULE });
    pinAddenda(root);
    const own = JSON.stringify(JSON.parse(record(root))).replaceAll(",", ",\r\n");
    fs.writeFileSync(path.join(root, ADDENDA_RECORD), own);
    assert.deepEqual(pinAddenda(root), { files: ["approver.addendum.md"], drift: [], written: false });
    assert.equal(record(root), own);
  });
  it("a project without addenda gets no record, and one whose last addendum is gone gets an empty one", () => {
    const none = locked({});
    assert.deepEqual(pinAddenda(none), { files: [], drift: [], written: false });
    assert.equal(fs.existsSync(path.join(none, ADDENDA_DIR)), false);

    const root = locked({ "approver.addendum.md": RULE });
    pinAddenda(root);
    fs.rmSync(path.join(root, ADDENDA_DIR, "approver.addendum.md"));
    assert.equal(pinAddenda(root).written, true);
    assert.deepEqual(JSON.parse(record(root)), { schemaVersion: 1, addenda: {} });
  });
  it("drift: changed, missing and unrecorded addenda are each reported", () => {
    const root = locked({ "approver.addendum.md": RULE, "builder.addendum.md": "x" });
    pinAddenda(root);
    put(root, "approver.addendum.md", "nothing to see");
    fs.rmSync(path.join(root, ADDENDA_DIR, "builder.addendum.md"));
    put(root, "intake.addendum.md", "y");
    const out = recordedDrift(root).join("\n");
    assert.match(out, /approver\.addendum\.md: changed since/);
    assert.match(out, /builder\.addendum\.md: recorded in factory\/addenda\/addenda\.lock\.json but missing/);
    assert.match(out, /intake\.addendum\.md: on disk but not in factory/);
  });
  it("a record that cannot be read is drift, and pin replaces it and says so", () => {
    for (const text of ["<<<<<<< HEAD\n", "{}"]) {
      const root = locked({ "approver.addendum.md": RULE });
      put(root, path.basename(ADDENDA_RECORD), text);
      assert.match(recordedDrift(root).join(), /addenda\.lock\.json: cannot be read/);
      const pin = pinAddenda(root);
      assert.equal(pin.written, true);
      assert.match(pin.drift.join(), /addenda\.lock\.json: cannot be read/);
      assert.deepEqual(recordedDrift(root), []);
    }
  });
  it("without a record, the hashes an older lock held are what a pin is compared with; with one, they are not read", () => {
    const old = { "approver.addendum.md": RULE_SHA };
    const same = locked({ "approver.addendum.md": RULE });
    assert.deepEqual(pinAddenda(same, old), { files: ["approver.addendum.md"], drift: [], written: true });
    const edited = locked({ "approver.addendum.md": "edited" });
    assert.match(pinAddenda(edited, old).drift.join(), /changed since it was pinned/);
    assert.deepEqual(pinAddenda(edited, old).drift, []);
  });
  it("pin refuses a lock that records no agents: the doctor could not accept what it pinned", () => {
    assert.throws(() => pinAddenda(locked({ "approver.addendum.md": RULE }, { agents: undefined })), /records no agents.*install/);
  });
  it("pin refuses an unusable addendum, and a repo with no lock, and writes nothing", () => {
    const bare = project({ "approver.addendum.md": RULE });
    assert.throws(() => pinAddenda(bare), /factory\.lock\.json/);
    const stray = locked({ "nobody.addendum.md": RULE });
    assert.throws(() => pinAddenda(stray), /no agent named "nobody"/);
    for (const root of [bare, stray]) assert.equal(fs.existsSync(path.join(root, ADDENDA_RECORD)), false);
  });
  it("pin does not write through a linked directory", () => {
    const root = locked({});
    const outside = tempDir("addenda-outside-");
    fs.writeFileSync(path.join(outside, "approver.addendum.md"), RULE);
    fs.symlinkSync(outside, path.join(root, ADDENDA_DIR), "junction");
    assert.throws(() => pinAddenda(root), /is a symlink/);
    assert.deepEqual(fs.readdirSync(outside), ["approver.addendum.md"]);
  });
});
