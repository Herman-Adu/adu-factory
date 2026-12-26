import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import { acquireLock } from "../src/lock.ts";

const now = new Date("2026-12-01T00:00:00Z");
const file = () => path.join(tempDir("lock-"), "build.lock");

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

  it("refuses when the lock changed hands between the liveness check and the takeover", () => {
    const f = file();
    fs.writeFileSync(f, JSON.stringify({ startedAt: "x", pid: 99999999 }));
    // The first look says the owner is dead; by the second, another run has taken the lock and is alive.
    const alive = (pid: number) => {
      if (pid !== 99999999) return true;
      fs.writeFileSync(f, JSON.stringify({ startedAt: "y", pid: process.pid }));
      return false;
    };
    assert.match(acquireLock(f, now, alive) ?? "", /another run holds .* alive/);
    assert.equal(JSON.parse(fs.readFileSync(f, "utf8")).pid, process.pid);
    assert.equal(fs.existsSync(`${f}.takeover`), false, "the claim is released");
  });

  it("refuses while another run is taking over, and leaves the lock alone", () => {
    const f = file();
    fs.writeFileSync(f, JSON.stringify({ startedAt: "x", pid: 99999999 }));
    fs.writeFileSync(`${f}.takeover`, "1\n");
    assert.match(acquireLock(f, now, () => false) ?? "", /taking over/);
    assert.equal(JSON.parse(fs.readFileSync(f, "utf8")).pid, 99999999);
    assert.equal(fs.existsSync(`${f}.takeover`), true, "a claim it did not make is not its to delete");
  });

  it("releases its claim after a takeover", () => {
    const f = file();
    fs.writeFileSync(f, JSON.stringify({ startedAt: "x", pid: 99999999 }));
    assert.equal(acquireLock(f, now, () => false), null);
    assert.equal(fs.existsSync(`${f}.takeover`), false);
  });

  it("refuses a lock it cannot read, rather than guess", () => {
    const f = file();
    fs.writeFileSync(f, "{ not json");
    assert.match(acquireLock(f, now, () => false) ?? "", /unreadable/);
    assert.equal(fs.readFileSync(f, "utf8"), "{ not json");
  });
});
