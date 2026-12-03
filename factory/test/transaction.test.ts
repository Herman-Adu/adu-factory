import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { RollbackFailed, allOrNothing } from "../src/transaction.ts";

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

  it("leaves the target alone when the snapshot itself fails", () => {
    fs.writeFileSync(at("a.txt"), "old");
    fs.writeFileSync(at("lock.json"), "old lock");
    // The second backup copy fails, as a locked file or a full disk would.
    const real = fs.cpSync;
    let calls = 0;
    const spy = mock.method(fs, "cpSync", (...args: Parameters<typeof fs.cpSync>) => {
      if (++calls === 2) throw new Error("locked");
      return real(...args);
    });
    try {
      assert.throws(() => allOrNothing(dir, ["a.txt", "lock.json"], () => assert.fail("work must not run")), /locked/);
    } finally {
      spy.mock.restore();
    }
    assert.equal(fs.readFileSync(at("a.txt"), "utf8"), "old");
    assert.equal(fs.readFileSync(at("lock.json"), "utf8"), "old lock");
    assert.deepEqual(fs.readdirSync(dir).sort(), ["a.txt", "lock.json"]);
  });

  it("keeps a directory that was already there, and prunes only the ones it created", () => {
    fs.mkdirSync(at("keep"));
    assert.throws(() => allOrNothing(dir, ["keep/a.txt", "keep/b.txt", "made/x/y.txt", "made/x/z.txt"], () => {
      fs.mkdirSync(at("made/x"), { recursive: true });
      fs.writeFileSync(at("keep/a.txt"), "1");
      fs.writeFileSync(at("made/x/y.txt"), "1");
      throw new Error("boom");
    }), /boom/);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["keep"]);
  });

  it("does not let a failed backup cleanup replace the result or the original error", () => {
    const real = fs.rmSync;
    const warn = mock.method(console, "warn", () => {});
    const rm = mock.method(fs, "rmSync", (...args: Parameters<typeof fs.rmSync>) => {
      if (String(args[0]).includes(".install-backup-")) throw new Error("EBUSY");
      return real(...args);
    });
    try {
      assert.equal(allOrNothing(dir, [], () => 5), 5);
      assert.throws(() => allOrNothing(dir, [], () => { throw new Error("original"); }), /original/);
      assert.equal(warn.mock.callCount(), 2);
    } finally {
      rm.mock.restore();
      warn.mock.restore();
    }
  });

  it("never deletes or restores through a symlink", (t) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "txn-out-"));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    fs.writeFileSync(path.join(outside, "keep.txt"), "outside");
    try {
      fs.symlinkSync(outside, at("linked"), "junction");
    } catch {
      return t.skip("cannot create a symlink here");
    }
    assert.throws(() => allOrNothing(dir, ["linked/keep.txt"], () => {
      fs.writeFileSync(path.join(outside, "keep.txt"), "changed");
      throw new Error("boom");
    }), /boom/);
    // Not ours to undo: rollback would have rewritten it from a backup taken through the link.
    assert.equal(fs.readFileSync(path.join(outside, "keep.txt"), "utf8"), "changed");
  });

  it("reports a failed rollback as such, keeping the backup", () => {
    fs.writeFileSync(at("a.txt"), "old");
    const real = fs.cpSync;
    // Let the snapshot copy through, then fail the restore.
    let calls = 0;
    const spy = mock.method(fs, "cpSync", (...args: Parameters<typeof fs.cpSync>) => {
      if (++calls === 2) throw new Error("locked");
      return real(...args);
    });
    try {
      assert.throws(() => allOrNothing(dir, ["a.txt"], () => { throw new Error("boom"); }), (e: unknown) => e instanceof RollbackFailed && /boom.*rolling back also failed for a.txt/.test(e.message));
    } finally {
      spy.mock.restore();
    }
    const kept = fs.readdirSync(dir).find((f) => f.startsWith(".install-backup-"));
    assert.ok(kept);
    // The numbered copies are mapped back to their paths, so recovery needs nothing else.
    const manifest = JSON.parse(fs.readFileSync(at(kept, "manifest.json"), "utf8")) as Record<string, string>;
    assert.deepEqual(manifest, { "0": "a.txt" });
    assert.equal(fs.readFileSync(at(kept, "0"), "utf8"), "old");
  });
});
