import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { allOrNothing } from "../src/transaction.ts";

let dir: string;
const at = (...p: string[]) => path.join(dir, ...p);
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "txn-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("allOrNothing", () => {
  it("returns the work's result and leaves no backup behind", () => {
    fs.writeFileSync(at("a.txt"), "old");
    assert.equal(allOrNothing(dir, ["a.txt"], () => { fs.writeFileSync(at("a.txt"), "new"); return 7; }), 7);
    assert.equal(fs.readFileSync(at("a.txt"), "utf8"), "new");
    assert.deepEqual(fs.readdirSync(dir), ["a.txt"]);
  });

  it("restores replaced files and directories, removes new ones, and rethrows", () => {
    fs.mkdirSync(at("src/deep"), { recursive: true });
    fs.writeFileSync(at("src/deep/x.txt"), "old x");
    fs.writeFileSync(at("factory.lock.json"), "old lock");
    assert.throws(() => allOrNothing(dir, ["src", "factory.lock.json", "fresh/new.txt", "gone.txt"], () => {
      fs.rmSync(at("src"), { recursive: true });
      fs.mkdirSync(at("src"));
      fs.writeFileSync(at("src/other.txt"), "partial");
      fs.mkdirSync(at("fresh"));
      fs.writeFileSync(at("fresh/new.txt"), "partial");
      fs.writeFileSync(at("factory.lock.json"), "new lock");
      throw new Error("disk full");
    }), /disk full/);
    assert.equal(fs.readFileSync(at("src/deep/x.txt"), "utf8"), "old x");
    assert.ok(!fs.existsSync(at("src/other.txt")));
    assert.ok(!fs.existsSync(at("fresh/new.txt")));
    assert.equal(fs.readFileSync(at("factory.lock.json"), "utf8"), "old lock");
    assert.deepEqual(fs.readdirSync(dir).sort(), ["factory.lock.json", "src"]);
  });
});
