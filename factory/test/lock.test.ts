import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { acquireLock } from "../src/lock.ts";

const now = new Date("2026-12-01T00:00:00Z");
const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lock-")), "build.lock");

describe("acquireLock", () => {
  it("takes a free lock and records this pid", () => {
    const f = file();
    assert.equal(acquireLock(f, now), null);
    assert.equal(JSON.parse(fs.readFileSync(f, "utf8")).pid, process.pid);
  });

  it("refuses while the owner is alive", () => {
    const f = file();
    assert.equal(acquireLock(f, now), null);
    assert.match(acquireLock(f, now, () => true) ?? "", /another run holds .* alive/);
  });

  it("takes over a lock whose owner died, as after a killed session", () => {
    const f = file();
    fs.writeFileSync(f, JSON.stringify({ startedAt: "x", pid: 99999999 }));
    assert.equal(acquireLock(f, now, () => false), null);
    assert.equal(JSON.parse(fs.readFileSync(f, "utf8")).pid, process.pid);
  });

  it("refuses a lock it cannot read, rather than guess", () => {
    const f = file();
    fs.writeFileSync(f, "{ not json");
    assert.match(acquireLock(f, now, () => false) ?? "", /unreadable/);
    assert.equal(fs.readFileSync(f, "utf8"), "{ not json");
  });
});
