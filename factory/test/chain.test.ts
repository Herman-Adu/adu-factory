import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { chainFiles, repoOfRemote } from "../src/chain-manifest.mjs";
import { installChain } from "../src/chain.ts";
import { CHAIN_REQUIRED_CHECKS } from "../src/doctor.ts";
import { BRANCH, TITLE, TYPES, branchFromIssue, checkConventions } from "../src/conventions.ts";

// The engine is untyped plain JS on purpose; load it without a declaration file.
const { branchFromIssue: chainBranchFromIssue, isValidBranch: chainIsValidBranch } = createRequire(import.meta.url)("../../chain/worktree/lib.mjs") as {
  branchFromIssue: (i: object) => string;
  isValidBranch: (n: string) => boolean;
};
const { REQUIRED_CHECKS } = createRequire(import.meta.url)("../../chain/worktree/checks.mjs") as { REQUIRED_CHECKS: string[] };
const template = path.resolve(import.meta.dirname, "../..");
const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
const read = (...p: string[]) => fs.readFileSync(path.join(...p), "utf8");

let target: string;
beforeEach(() => {
  target = fs.mkdtempSync(path.join(os.tmpdir(), "chain-install-"));
});
afterEach(() => fs.rmSync(target, { recursive: true, force: true }));

describe("installChain", () => {
  it("ships the engine, the station skills and Matt's pinned set, and no tests", () => {
    const r = installChain(template, target, undefined, "o/r");
    for (const f of [
      "scripts/worktree.mjs", "scripts/worktree/gate.mjs", "scripts/verify.mjs", "scripts/rungs-stop-hook.mjs",
      "scripts/skills-vendor.mjs", ".claude/skills/start-work/SKILL.md", ".claude/skills/finish-work/SKILL.md",
      ".claude/skills/tdd/SKILL.md", ".claude/skills/vendor.lock.json", ".claude/skills/LICENSE.mattpocock-skills",
    ]) assert.ok(fs.existsSync(path.join(target, f)), `${f} missing`);
    assert.ok(!Object.keys(r.files).some((f) => /\.test\.mjs$|test-kit|fake-gh/.test(f)));
    assert.ok(!fs.existsSync(path.join(target, "scripts/worktree/gate.test.mjs")));
    // The lock records exactly what was written.
    for (const [rel, hash] of Object.entries(r.files)) assert.equal(sha256(read(target, rel)), hash, rel);
  });

  it("the installed vendored set passes its own drift check", () => {
    installChain(template, target, undefined, null);
    const out = execFileSync("node", ["scripts/skills-vendor.mjs", "check"], { cwd: target, encoding: "utf8" });
    assert.match(out, /match mattpocock\/skills@/);
  });

  describe("skills:check covers the chain's own files too", () => {
    const check = () => {
      try {
        return { code: 0, out: execFileSync("node", ["scripts/skills-vendor.mjs", "check"], { cwd: target, encoding: "utf8", stdio: "pipe" }) };
      } catch (e) {
        const err = e as { status: number; stderr: string };
        return { code: err.status, out: err.stderr };
      }
    };
    const install = () => {
      const r = installChain(template, target, undefined, null);
      fs.writeFileSync(path.join(target, "factory.lock.json"), JSON.stringify({ schemaVersion: 1, chain: r.files }));
    };

    it("passes when every chain file is as installed", () => {
      install();
      assert.equal(check().code, 0);
    });

    it("fails naming an edited station skill", () => {
      install();
      fs.appendFileSync(path.join(target, ".claude/skills/make-pr/SKILL.md"), "\nlocal edit\n");
      const r = check();
      assert.equal(r.code, 1);
      assert.match(r.out, /\.claude\/skills\/make-pr\/SKILL\.md: changed/);
    });

    it("passes with no factory.lock.json, or one without a chain section", () => {
      installChain(template, target, undefined, null);
      assert.equal(check().code, 0);
      fs.writeFileSync(path.join(target, "factory.lock.json"), JSON.stringify({ schemaVersion: 1 }));
      assert.equal(check().code, 0);
    });

    it("reports chain and vendored drift together", () => {
      install();
      fs.appendFileSync(path.join(target, ".claude/skills/make-pr/SKILL.md"), "\nlocal edit\n");
      fs.appendFileSync(path.join(target, ".claude/skills/tdd/SKILL.md"), "\nlocal edit\n");
      const r = check();
      assert.equal(r.code, 1);
      assert.match(r.out, /make-pr\/SKILL\.md: changed/);
      assert.match(r.out, /tdd: changed/);
    });

    it("fails clearly on an unreadable lock or a path that leaves the repo", () => {
      installChain(template, target, undefined, null);
      fs.writeFileSync(path.join(target, "factory.lock.json"), "{not json");
      assert.match(check().out, /factory\.lock\.json: unreadable/);
      fs.writeFileSync(path.join(target, "factory.lock.json"), JSON.stringify({ chain: { "../outside.txt": "x" } }));
      assert.match(check().out, /\.\.\/outside\.txt: outside the repo/);
    });

    it("fails naming a deleted station skill", () => {
      install();
      fs.rmSync(path.join(target, ".claude/skills/finish-work"), { recursive: true });
      const r = check();
      assert.equal(r.code, 1);
      assert.match(r.out, /\.claude\/skills\/finish-work\/SKILL\.md: missing/);
    });
  });

  it("never overwrites a project's own starters, and says so", () => {
    fs.writeFileSync(path.join(target, "CLAUDE.md"), "mine\n");
    fs.writeFileSync(path.join(target, "worktree.config.json"), "{\"mine\":true}\n");
    fs.mkdirSync(path.join(target, "docs/agents"), { recursive: true });
    fs.writeFileSync(path.join(target, "docs/agents/domain.md"), "mine\n");
    const r = installChain(template, target, undefined, "o/r");
    assert.equal(read(target, "CLAUDE.md"), "mine\n");
    assert.equal(read(target, "worktree.config.json"), "{\"mine\":true}\n");
    assert.equal(read(target, "docs/agents/domain.md"), "mine\n");
    assert.equal(r.config, "kept");
    assert.deepEqual(r.starters.stale, [
      { to: "docs/agents/domain.md", from: "chain/docs-agents/domain.md", since: null },
      { to: "CLAUDE.md", from: "chain/templates/CLAUDE.md", since: null },
    ]);
    assert.ok(r.starters.written.includes("AGENTS.md"));
    assert.ok(r.starters.written.includes("docs/agents/rungs.md"));
  });

  describe("a re-install over older starters", () => {
    const RUNGS = "docs/agents/rungs.md";
    const put = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(target, rel)), { recursive: true });
      fs.writeFileSync(path.join(target, rel), text);
    };
    const shipped = read(template, "chain/docs-agents/rungs.md").replace(/\r\n/g, "\n");

    it("upgrades one the project never touched, CRLF checkout or not, and records the new text", () => {
      put(RUNGS, "old\r\n");
      put("CLAUDE.md", "old\n");
      const r = installChain(template, target, { starters: { [RUNGS]: sha256("old\n"), "CLAUDE.md": sha256("old\n") } }, "o/r");
      assert.deepEqual(r.starters.updated, [RUNGS, "CLAUDE.md"]);
      assert.equal(read(target, RUNGS), shipped);
      assert.equal(r.starterHashes[RUNGS], sha256(shipped));
    });

    it("fills {{repo}} in an upgraded one", () => {
      put("docs/agents/issue-tracker.md", "old\n");
      installChain(template, target, { starters: { "docs/agents/issue-tracker.md": sha256("old\n") } }, "acme/widgets");
      assert.match(read(target, "docs/agents/issue-tracker.md"), /GitHub issues on `acme\/widgets`/);
    });

    it("keeps an edited one, and names it as stale because the template's text changed", () => {
      put(RUNGS, "old\nours\n");
      const r = installChain(template, target, { sha: "aaa", starters: { [RUNGS]: sha256("old\n") } }, "o/r");
      assert.equal(read(target, RUNGS), "old\nours\n");
      assert.deepEqual(r.starters.stale, [{ to: RUNGS, from: "chain/docs-agents/rungs.md", since: "aaa" }]);
      assert.deepEqual(r.starters.updated, []);
    });

    it("keeps an edited one without calling it stale while the template's text has not moved", () => {
      const first = installChain(template, target, undefined, "o/r");
      put(RUNGS, `${shipped}ours\n`);
      const r = installChain(template, target, { starters: first.starterHashes }, "o/r");
      assert.equal(read(target, RUNGS), `${shipped}ours\n`);
      assert.deepEqual(r.starters.kept, [RUNGS]);
      assert.deepEqual(r.starters.stale, []);
    });

    it("names a stale one on every install until the project changes it, from the text it was last in line with", () => {
      put(RUNGS, "old\nours\n");
      const one = installChain(template, target, { sha: "aaa", starters: { [RUNGS]: sha256("old\n") } }, "o/r");
      const lock = (r: typeof one, sha: string) => ({ sha, starters: r.starterHashes, staleStarters: r.staleStarters });
      const two = installChain(template, target, lock(one, "bbb"), "o/r");
      assert.deepEqual(two.starters.stale, one.starters.stale, "still behind since aaa, not bbb");
      put(RUNGS, `${shipped}ours\n`);
      const three = installChain(template, target, lock(two, "ccc"), "o/r");
      assert.deepEqual(three.starters.stale, []);
      assert.deepEqual(three.starters.kept, [RUNGS]);
      // The edit may not have been the merge, so when the template moves again the diff still starts at aaa.
      const moved = { ...lock(three, "ddd"), starters: { ...three.starterHashes, [RUNGS]: sha256("older\n") } };
      assert.deepEqual(installChain(template, target, moved, "o/r").starters.stale, one.starters.stale);
      put(RUNGS, shipped);
      assert.deepEqual(installChain(template, target, moved, "o/r").staleStarters, {}, "in line again");
    });

    // The template's text is fixed here, so an earlier one is played by a hash in the lock.
    it("stops naming one once the template's text is back to what the file started from", () => {
      put(RUNGS, "ours\n");
      const lock = { sha: "bbb", starters: { [RUNGS]: sha256("b\n") }, staleStarters: { [RUNGS]: { textHash: sha256("ours\n"), since: "aaa", base: sha256(shipped) } } };
      const r = installChain(template, target, lock, "o/r");
      assert.deepEqual(r.starters.kept, [RUNGS]);
      assert.deepEqual(r.staleStarters, {});
      // Edited since it was named, it may hold the text that was taken back, so it is named from there.
      put(RUNGS, "ours and b\n");
      assert.deepEqual(installChain(template, target, lock, "o/r").starters.stale.map((s) => s.since), ["bbb"]);
    });

    it("names one edited since it was last named even when the template goes back: it may hold the text taken back", () => {
      put(RUNGS, "ours\n");
      const start = { sha: "bbb", starters: { [RUNGS]: sha256("b\n") }, staleStarters: { [RUNGS]: { textHash: sha256("ours\n"), since: "aaa", base: sha256("a\n") } } };
      put(RUNGS, "ours and b\n");
      const r = installChain(template, target, start, "o/r");
      assert.deepEqual(r.staleStarters[RUNGS], { textHash: sha256("ours and b\n"), since: "aaa", base: null });
    });

    it("upgrades one put back to the template text it started from", () => {
      put(RUNGS, "a\n");
      for (const textHash of [null, sha256("ours\n")]) {
        put(RUNGS, "a\n");
        const r = installChain(template, target, { sha: "bbb", starters: { [RUNGS]: sha256("b\n") }, staleStarters: { [RUNGS]: { textHash, since: "aaa", base: sha256("a\n") } } }, "o/r");
        assert.deepEqual(r.starters.updated, [RUNGS]);
        assert.deepEqual(r.staleStarters, {});
      }
    });

    it("still names a stale one that was deleted and then restored, whenever the template moved", () => {
      const restored = (previous: Parameters<typeof installChain>[2]) => {
        fs.rmSync(path.join(target, RUNGS), { force: true });
        const gone = installChain(template, target, previous, "o/r");
        assert.deepEqual(gone.starters.deleted, [RUNGS]);
        put(RUNGS, "old\nours\n");
        return installChain(template, target, { sha: "ccc", starters: gone.starterHashes, staleStarters: gone.staleStarters }, "o/r").starters.stale.map((s) => s.since);
      };
      const named = { [RUNGS]: { textHash: sha256("old\nours\n"), since: "aaa", base: sha256("old\n") } };
      assert.deepEqual(restored({ sha: "bbb", starters: { [RUNGS]: sha256(shipped) }, staleStarters: named }), ["aaa"]);
      assert.deepEqual(restored({ sha: "bbb", starters: { [RUNGS]: sha256("old\n") } }), ["bbb"], "it moved while the file was gone");
    });

    it("does not bring back one the project deleted, and says so", () => {
      const first = installChain(template, target, undefined, "o/r");
      fs.rmSync(path.join(target, RUNGS));
      const r = installChain(template, target, { starters: first.starterHashes }, "o/r");
      assert.ok(!fs.existsSync(path.join(target, RUNGS)));
      assert.deepEqual(r.starters.deleted, [RUNGS]);
      assert.deepEqual(r.starters.written, []);
      assert.ok(RUNGS in r.starterHashes, "so the next install leaves it deleted too");
    });

    it("keeps the repo name an earlier install used when this checkout has no GitHub origin", () => {
      const TRACKER = "docs/agents/issue-tracker.md";
      const first = installChain(template, target, undefined, "acme/widgets");
      assert.equal(first.repo, "acme/widgets");
      const r = installChain(template, target, { starters: first.starterHashes, repo: first.repo }, null);
      assert.deepEqual(r.starters.updated, []);
      assert.match(read(target, TRACKER), /acme\/widgets/);
      assert.equal(r.repo, "acme/widgets");
    });

    it("never takes an edit for template text on a later install", () => {
      put(RUNGS, "old\nours\n");
      const r = installChain(template, target, { starters: { [RUNGS]: sha256("old\n") } }, "o/r");
      installChain(template, target, { starters: r.starterHashes }, "o/r");
      assert.equal(read(target, RUNGS), "old\nours\n");
    });

    it("with no hash in the lock, upgrades a file that is any text the template once shipped, whichever repo name it was filled with", () => {
      const history = (from: string) => (from.endsWith("rungs.md") || from.endsWith("triage-labels.md") || from.endsWith("domain.md") ? ["newer {{repo}}\r\n", "oldest {{repo}}\n"] : []);
      put(RUNGS, "oldest o/r\n");
      put("docs/agents/triage-labels.md", "newer <owner>/<repo>\n");
      put("docs/agents/domain.md", "oldest o/r, ours\n");
      const r = installChain(template, target, undefined, "o/r", history);
      assert.deepEqual(r.starters.updated, [RUNGS, "docs/agents/triage-labels.md"]);
      assert.deepEqual(r.starters.stale.map((s) => s.to), ["docs/agents/domain.md"]);
      assert.equal(read(target, "docs/agents/domain.md"), "oldest o/r, ours\n");
    });

    it("trusts the lock's hash over history: a project that went back to an older text chose it", () => {
      put(RUNGS, "oldest\n");
      const r = installChain(template, target, { starters: { [RUNGS]: sha256("newer\n") } }, "o/r", () => ["oldest\n"]);
      assert.equal(read(target, RUNGS), "oldest\n");
      assert.deepEqual(r.starters.stale.map((s) => s.to), [RUNGS]);
    });

    it("never upgrades worktree.config.json, even an untouched one: it is settings, not a doc", () => {
      put("worktree.config.json", "{}\n");
      const r = installChain(template, target, { starters: { "worktree.config.json": sha256("{}\n") } }, "o/r", () => ["{}\n"]);
      assert.equal(read(target, "worktree.config.json"), "{}\n");
      assert.ok(!("worktree.config.json" in r.starterHashes));
      assert.deepEqual(r.removed, []);
    });

    it("removes a starter the template retired, unless it was edited", () => {
      put("docs/agents/gone.md", "old\n");
      put("docs/agents/edited.md", "ours\n");
      const r = installChain(template, target, { starters: { "docs/agents/gone.md": sha256("old\n"), "docs/agents/edited.md": sha256("old\n") } }, "o/r");
      assert.deepEqual(r.removed, ["docs/agents/gone.md"]);
      assert.equal(read(target, "docs/agents/edited.md"), "ours\n");
      assert.match(r.warnings.join("\n"), /docs\/agents\/edited\.md.*edited locally/);
    });
  });

  it("fills {{repo}} in a starter from the target's remote, else leaves a placeholder", () => {
    installChain(template, target, undefined, "acme/widgets");
    assert.match(read(target, "docs/agents/issue-tracker.md"), /GitHub issues on `acme\/widgets`/);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "chain-install-"));
    try {
      installChain(template, other, undefined, null);
      assert.match(read(other, "docs/agents/issue-tracker.md"), /on `<owner>\/<repo>`/);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it("merges the Stop hook into existing settings, keeps the rest, and is idempotent", () => {
    fs.mkdirSync(path.join(target, ".claude"));
    fs.writeFileSync(path.join(target, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["Bash(gh api:*)"] }, hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] } }));
    assert.equal(installChain(template, target, undefined, null).settings, "merged");
    const s = JSON.parse(read(target, ".claude/settings.json"));
    assert.deepEqual(s.permissions, { allow: ["Bash(gh api:*)"] });
    assert.equal(s.hooks.Stop.length, 2);
    assert.equal(installChain(template, target, undefined, null).settings, "unchanged");
  });

  it("refuses unreadable settings instead of replacing them", () => {
    fs.mkdirSync(path.join(target, ".claude"));
    fs.writeFileSync(path.join(target, ".claude/settings.json"), "{ not json");
    assert.throws(() => installChain(template, target, undefined, null), /not valid JSON/);
  });

  it("refuses settings it cannot merge into, whatever their shape", () => {
    fs.mkdirSync(path.join(target, ".claude"));
    for (const bad of ["null", "[]", '{"hooks":{"Stop":{}}}', '{"hooks":3}']) {
      fs.writeFileSync(path.join(target, ".claude/settings.json"), bad);
      assert.throws(() => installChain(template, target, undefined, null), /Stop hook can be merged/, bad);
    }
  });

  it("ignores a lock entry that points outside the target", () => {
    const outside = path.join(path.dirname(target), `outside-${path.basename(target)}`);
    fs.writeFileSync(outside, "keep\n");
    try {
      const r = installChain(template, target, { chain: { [`../${path.basename(outside)}`]: sha256("keep\n") } }, null);
      assert.equal(fs.readFileSync(outside, "utf8"), "keep\n");
      assert.match(r.warnings.join("\n"), /outside the target/);
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });

  it("refuses to write through a symlinked destination directory", (ctx) => {
    const shared = fs.mkdtempSync(path.join(os.tmpdir(), "chain-shared-"));
    try {
      fs.mkdirSync(path.join(target, ".claude"));
      try {
        fs.symlinkSync(shared, path.join(target, ".claude/skills"), "junction");
      } catch {
        return ctx.skip("cannot create a symlink here");
      }
      assert.throws(() => installChain(template, target, undefined, null), /symlink/);
      assert.deepEqual(fs.readdirSync(shared), [], "nothing may land in the linked directory");
      assert.ok(!fs.existsSync(path.join(target, "scripts")), "the preflight stops the install before any write");
    } finally {
      fs.rmSync(shared, { recursive: true, force: true });
    }
  });

  it("never removes a retired file that sits behind a symlinked directory", (ctx) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "chain-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "helper.mjs"), "keep\n");
      fs.mkdirSync(path.join(target, "scripts"));
      try {
        fs.symlinkSync(outside, path.join(target, "scripts/retired"), "junction");
      } catch {
        return ctx.skip("cannot create a symlink here");
      }
      const r = installChain(template, target, { chain: { "scripts/retired/helper.mjs": sha256("keep\n") } }, null);
      assert.equal(fs.readFileSync(path.join(outside, "helper.mjs"), "utf8"), "keep\n");
      assert.match(r.warnings.join("\n"), /symlink/);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("removes a file an earlier install shipped and the template dropped, unless it was edited", () => {
    fs.mkdirSync(path.join(target, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(target, "scripts/gone.mjs"), "old\n");
    fs.writeFileSync(path.join(target, "scripts/edited.mjs"), "local edit\n");
    const r = installChain(template, target, { chain: { "scripts/gone.mjs": sha256("old\n"), "scripts/edited.mjs": sha256("old\n") } }, null);
    assert.deepEqual(r.removed, ["scripts/gone.mjs"]);
    assert.ok(!fs.existsSync(path.join(target, "scripts/gone.mjs")));
    assert.ok(fs.existsSync(path.join(target, "scripts/edited.mjs")));
    assert.match(r.warnings.join("\n"), /scripts\/edited\.mjs.*edited locally/);
  });
});

describe("repoOfRemote", () => {
  it("reads https and ssh remotes", () => {
    assert.equal(repoOfRemote("https://github.com/Herman-Adu/adu-dev.git"), "Herman-Adu/adu-dev");
    assert.equal(repoOfRemote("git@github.com:o/r.git\n"), "o/r");
    assert.equal(repoOfRemote("https://example.com/x"), null);
  });
});

describe("what install copies is self-contained", () => {
  // install copies factory/src and factory/bin into a target and nothing from chain/, so a
  // relative import that leaves factory/ is unresolved there.
  it("no file under factory/src, factory/bin or factory/dashboard imports from outside factory/", () => {
    for (const dir of ["factory/src", "factory/bin", "factory/dashboard"]) {
      for (const name of fs.readdirSync(path.join(template, dir))) {
        const file = path.join(template, dir, name);
        for (const m of read(file).matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']*)["']/g)) {
          const resolved = path.resolve(path.dirname(file), m[1]!);
          assert.ok(!path.relative(path.join(template, "factory"), resolved).startsWith(".."), `${dir}/${name} imports ${m[1]}`);
        }
      }
    }
  });
});

describe("the template's own copy of the chain", () => {
  it("drift check names a stale generated doc, and sync would remove it", () => {
    const stale = path.join(template, "docs/agents/retired.md");
    fs.writeFileSync(stale, "old\n");
    try {
      assert.throws(() => execFileSync("node", ["chain/sync.mjs", "--check"], { cwd: template, encoding: "utf8", stdio: "pipe" }), /stale: docs\/agents\/retired\.md/);
    } finally {
      fs.rmSync(stale, { force: true });
    }
  });

  it("has not drifted from chain/ (CI runs the same check)", () => {
    execFileSync("node", ["chain/sync.mjs", "--check"], { cwd: template, encoding: "utf8" });
  });

  it("ships nothing that names adu-dev, a stack or a host", () => {
    const wording = [/adu-dev/i, /adu-cms/i, /notum/i, /\bVercel\b/i, /\bStrapi\b/i, /CONTENT_SOURCE/, /docs\/STATE\.md/];
    for (const f of chainFiles(template).filter((x) => x.to.startsWith("docs/agents/") || x.to === "CLAUDE.md")) {
      const text = read(template, f.from);
      assert.deepEqual(wording.filter((re) => re.test(text)).map(String), [], f.from);
    }
  });
});

// The stations assume one branch rule and one title rule, and finish-work waits on two check names.
// This repo's own conventions workflow has to be the thing that enforces them.
describe("the stations and this repo's conventions workflow agree", () => {
  const issues = [
    { number: 37, title: "feat: install ships the chain, the template syncs its own copy, and CI checks drift" },
    { number: 12, title: "fix(gate): a typo", labels: ["bug"] },
    { number: 5, title: "Docs only", labels: [{ name: "documentation" }] },
    { number: 9, title: "chore!: Ünïcode & symbols -- everywhere" },
    { number: 1, title: "" },
  ];

  it("every branch start-work names passes the conventions check", () => {
    for (const issue of issues) {
      const name = chainBranchFromIssue(issue);
      assert.equal(name, branchFromIssue(issue), "the two name derivations differ");
      assert.deepEqual(checkConventions("feat: ok", name), [], name);
    }
  });

  it("the chain's branch rule is the conventions rule", () => {
    assert.equal(BRANCH.source, new RegExp(BRANCH.source).source);
    const samples = [
      "feat/1-a", "fix/16-forge-scene-lint", "feat/1", "feat/x-1", "Feat/1-a", "feat/1-A", "feat/1-a_b", "feat/1-a--b", "feat/1-a-",
      "chore/0-x", "unknown/1-a", "feat//1-a", "feat/1-a/b", ...TYPES.map((t) => `${t}/2-x`),
    ];
    for (const s of samples) assert.equal(chainIsValidBranch(s), BRANCH.test(s), s);
  });

  it("finish-work's PR title rule is the title rule the conventions check enforces", () => {
    const skill = read(template, "chain/skills/make-pr/SKILL.md");
    assert.match(skill, /Conventional Commit, at most 72 chars after the type/);
    assert.ok(TITLE.test(`feat(x): ${"a".repeat(70)}`));
    assert.ok(!TITLE.test(`feat(x): ${"a".repeat(72)}`));
  });

  it("CI exposes the check names finish-work waits for", () => {
    const skill = read(template, "chain/skills/finish-work/SKILL.md");
    assert.match(skill, /node scripts\/worktree\.mjs finish <issue>/, "the skill calls the command, which owns the rules");
    const jobs = (file: string) => [...read(template, ".github/workflows", file).matchAll(/^  ([a-z][\w-]*):\s*$/gm)].map((m) => m[1]);
    // A job's check name is its `name:` if set, else its id. Neither job sets one.
    assert.ok(jobs("ci.yml").includes("verify"));
    assert.ok(jobs("conventions.yml").includes("conventions"));
    assert.ok(!/^    name:/m.test(read(template, ".github/workflows/ci.yml")), "a job `name:` would rename the check");
    assert.ok(!/^    name:/m.test(read(template, ".github/workflows/conventions.yml")), "a job `name:` would rename the check");
  });

  it("CI skips verify on a draft and runs it when the PR is marked ready, which finish-work waits on", () => {
    const wf = read(template, ".github/workflows/ci.yml");
    assert.match(wf, /types: \[opened, synchronize, reopened, ready_for_review\]/);
    assert.match(wf, /^    if: github\.event_name != 'pull_request' \|\| !github\.event\.pull_request\.draft$/m);
    assert.deepEqual(REQUIRED_CHECKS, ["verify", "conventions"]);
    assert.deepEqual(CHAIN_REQUIRED_CHECKS, REQUIRED_CHECKS, "the doctor's copy (factory/src/doctor.ts) must match the chain's");
  });

  it("CI keeps a draft run out of the group a ready run cancels in, or a skipped run cancels the real one (#137)", () => {
    const wf = read(template, ".github/workflows/ci.yml");
    assert.match(wf, /^  group: .*pull_request\.draft && 'draft' \|\| 'ready'/m);
    assert.match(wf, /^  cancel-in-progress: /m);
  });

  it("CI runs the verify runner, so its steps are the config's steps", () => {
    assert.match(read(template, ".github/workflows/ci.yml"), /- run: npm run verify$/m);
  });

  it("the conventions workflow re-runs on an edited title and runs on every PR", () => {
    const wf = read(template, ".github/workflows/conventions.yml");
    assert.match(wf, /types: \[opened, edited, synchronize, reopened\]/);
    assert.match(wf, /PR_TITLE: \$\{\{ github\.event\.pull_request\.title \}\}/);
    assert.match(wf, /HEAD_REF: \$\{\{ github\.head_ref \}\}/);
  });
});
