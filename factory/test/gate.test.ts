import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import { openCheckBox } from "../src/check-box.ts";
import { protectedViolations, runGate, withGateLock } from "../src/gate.ts";
import { globToRegExp } from "../src/glob.ts";
import { SandboxConfigSchema } from "../src/schemas.ts";
import { fakeSbx } from "./fake-sbx.ts";
import { npm } from "./package-managers.ts";

describe("protected paths", () => {
  const patterns = ["factory/**", ".github/**", ".claude/**"];

  it("matches nested files under a protected directory", () => {
    assert.deepEqual(protectedViolations(["factory/checks.json", ".github/workflows/ci.yml", "src/a.ts"], patterns), [
      "factory/checks.json",
      ".github/workflows/ci.yml",
    ]);
  });

  it("does not match a lookalike", () => {
    assert.deepEqual(protectedViolations(["factory-notes.md", "src/factory/x.ts"], patterns), []);
  });

  it("matches a protected path whose name contains a newline", () => {
    const names = ["factory/a\nb.json", "factory/sub/c\nd.json"];
    assert.deepEqual(protectedViolations(names, patterns), names);
  });

  it("a single star stays within one segment", () => {
    assert.equal(globToRegExp("src/*.ts").test("src/a.ts"), true);
    assert.equal(globToRegExp("src/*.ts").test("src/deep/a.ts"), false);
  });
});

describe("withGateLock", () => {
  const dir = () => tempDir("gate-lock-");
  it("holds the lock while it runs, refuses a second gate, and lets go also after a throw", () => {
    const d = dir();
    withGateLock(d, () => assert.throws(() => withGateLock(d, () => assert.fail("ran")), /another run holds .*gate\.lock/));
    assert.throws(() => withGateLock(d, () => { throw new Error("boom"); }), /boom/);
    assert.equal(withGateLock(d, () => 7), 7);
    assert.deepEqual(fs.readdirSync(d), []);
  });
  it("leaves a lock that is not its own: ours was deleted and another gate took it", () => {
    const d = dir();
    withGateLock(d, () => fs.writeFileSync(path.join(d, "gate.lock"), JSON.stringify({ pid: process.ppid })));
    assert.deepEqual(fs.readdirSync(d), ["gate.lock"]);
  });
});

describe("runGate", () => {
  /** A bare origin with main, plus a clone whose branch edits one file, or moves `from` to `changed`. */
  function fixture(changed: string, from?: string) {
    const dir = tempDir("gate-");
    const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe" });
    const origin = path.join(dir, "origin.git");
    git(dir, "init", "--bare", "-b", "main", origin);
    const work = path.join(dir, "work");
    git(dir, "clone", origin, work);
    git(work, "config", "user.email", "t@example.com");
    git(work, "config", "user.name", "t");
    fs.writeFileSync(path.join(work, "README.md"), "x");
    if (from) {
      fs.mkdirSync(path.dirname(path.join(work, from)), { recursive: true });
      fs.writeFileSync(path.join(work, from), "enough content that git sees a move as a rename\n".repeat(8));
    }
    git(work, "add", ".");
    git(work, "commit", "-m", "init");
    git(work, "push", "origin", "main");
    git(work, "checkout", "-b", "feat/1-x");
    fs.mkdirSync(path.dirname(path.join(work, changed)), { recursive: true });
    if (from) git(work, "mv", from, changed);
    else fs.writeFileSync(path.join(work, changed), "y");
    git(work, "add", ".");
    git(work, "commit", "-m", "change");
    return work;
  }
  /** The gate in a stand-in sandbox, on the branch of `work`. */
  const opts = (work: string, command: string, postSetup: string[][] = []) => {
    const sbx = fakeSbx();
    const root = path.join(path.dirname(work), "main");
    const spec = { root, issue: 1, role: "gate" as const, agent: "shell" as const, packageManager: npm, config: SandboxConfigSchema.parse({ template: "t:v1" }) };
    return {
      sbx, checks: { schemaVersion: 1 as const, checks: [{ name: "c", command, timeoutSeconds: 20 }] },
      worktree: work, protectedPaths: ["factory/**"], base: "main", round: 1, phase: "pre-review" as const,
      open: () => openCheckBox(sbx, spec, { root, worktree: work, branch: "feat/1-x", base: "main", postSetup, envFiles: [] }),
    };
  };

  it("passes a green check on an ordinary change", () => {
    const r = runGate(opts(fixture("src/a.ts"), `node -e "process.exit(0)"`));
    assert.equal(r.passed, true);
  });

  it("runs the checks in the sandbox, on what is committed, and leaves neither a file on the host nor the sandbox", () => {
    const work = fixture("src/a.ts");
    fs.writeFileSync(path.join(work, "src/a.ts"), "edited and not committed");
    const o = opts(work, `node -e "require('fs').writeFileSync('made', ''); console.error(process.cwd(), require('fs').readFileSync('src/a.ts', 'utf8')); process.exit(1)"`);
    const { tail } = runGate(o).results[0] ?? { tail: "" };
    assert.match(tail, /workspace y/, "the committed file, in the sandbox");
    assert.equal(fs.existsSync(path.join(work, "made")), false);
    assert.deepEqual(o.sbx.names(), []);
  });

  it("throws when there is no sandbox to be had, and runs nothing on the host instead", () => {
    const work = fixture("src/a.ts");
    const o = opts(work, `node -e "require('fs').writeFileSync('made', '')"`);
    o.sbx.settings["browser.enabled"] = true;
    assert.throws(() => runGate(o), /browser\.enabled/);
    assert.equal(fs.existsSync(path.join(work, "made")), false);
  });

  it("a repo setup that fails is a failed check with its output, for the builder to read: the branch may have broken it", () => {
    const r = runGate(opts(fixture("src/a.ts"), `node -e "process.exit(0)"`, [["node", "-e", "console.error('lockfile is out of date'); process.exit(1)"]]));
    assert.equal(r.passed, false);
    assert.deepEqual(r.results.map((x) => [x.name, x.exitCode]), [["setup", 1]]);
    assert.match(r.results[0]?.tail ?? "", /lockfile is out of date/);
  });

  it("fails a broken check and keeps the output tail", () => {
    const r = runGate(opts(fixture("src/a.ts"), `node -e "console.error('boom'); process.exit(3)"`));
    assert.equal(r.passed, false);
    assert.equal(r.results[0]?.exitCode, 3);
    assert.match(r.results[0]?.tail ?? "", /boom/);
  });

  it("fails a green build that touches a protected path", () => {
    const r = runGate(opts(fixture("factory/checks.json"), `node -e "process.exit(0)"`));
    assert.equal(r.passed, false);
    assert.deepEqual(r.protectedViolations, ["factory/checks.json"]);
  });

  it("fails a protected file moved out of its directory (rename detection)", () => {
    const r = runGate(opts(fixture("docs/checks.json", "factory/checks.json"), `node -e "process.exit(0)"`));
    assert.equal(r.passed, false);
    assert.ok(r.protectedViolations.includes("factory/checks.json"), "the rename's source must be reported");
  });

  it("fails a protected path whose name git would quote", () => {
    const r = runGate(opts(fixture("factory/café.json"), `node -e "process.exit(0)"`));
    assert.equal(r.passed, false);
    assert.deepEqual(r.protectedViolations, ["factory/café.json"]);
  });

  describe("after the builder merges origin/<base> to resolve a conflict (#123)", () => {
    /** The branch touches `changed`; main then gains `landed`, and the branch merges origin/main. */
    function merged(changed: string, landed: string) {
      const work = fixture(changed);
      const git = (...a: string[]) => execFileSync("git", a, { cwd: work, stdio: "pipe" });
      git("checkout", "main");
      fs.mkdirSync(path.dirname(path.join(work, landed)), { recursive: true });
      fs.writeFileSync(path.join(work, landed), "from main");
      git("add", ".");
      git("commit", "-m", "main moves on");
      git("push", "origin", "main");
      git("checkout", "feat/1-x");
      git("merge", "--no-edit", "origin/main");
      return work;
    }

    it("judges only the branch's own change, not what the merge brought in from the base", () => {
      const r = runGate(opts(merged("src/a.ts", "factory/landed.json"), `node -e "process.exit(0)"`));
      assert.equal(r.passed, true);
      assert.deepEqual(r.protectedViolations, []);
    });

    it("still fails a protected path the branch changed, merge commit or not", () => {
      const r = runGate(opts(merged("factory/checks.json", "src/landed.ts"), `node -e "process.exit(0)"`));
      assert.equal(r.passed, false);
      assert.deepEqual(r.protectedViolations, ["factory/checks.json"]);
    });
  });
});
