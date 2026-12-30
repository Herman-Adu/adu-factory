import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import { parseConfig, readConfig, type ChainConfig } from "../../chain/worktree/config.mjs";
import { branchFromIssue, isValidBranch as chainIsValidBranch } from "../../chain/worktree/lib.mjs";
import { chainFiles, repoOfRemote } from "../src/chain-manifest.mjs";
import type { PreviousInstall } from "../src/chain.ts";
import { installChain } from "./install-chain.ts";
import { BRANCH, TITLE, TYPES, checkConventions } from "../src/conventions.ts";

const template = path.resolve(import.meta.dirname, "../..");
const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
const read = (...p: string[]) => fs.readFileSync(path.join(...p), "utf8");

let target: string;
beforeEach(() => {
  target = tempDir("chain-install-");
});

describe("installChain", () => {
  it("ships the engine, the station skills and Matt's pinned set, and no tests", () => {
    const r = installChain(template, target, undefined, "o/r");
    for (const f of [
      "scripts/worktree.mjs", "scripts/worktree/gate.mjs", "scripts/verify.mjs", "scripts/rungs-stop-hook.mjs",
      "scripts/skills-vendor.mjs", ".claude/skills/start-work/SKILL.md", ".claude/skills/finish-work/SKILL.md",
      ".claude/skills/tdd/SKILL.md", ".claude/skills/vendor.lock.json", ".claude/skills/LICENSE.mattpocock-skills",
    ]) assert.ok(fs.existsSync(path.join(target, f)), `${f} missing`);
    assert.ok(!Object.keys(r.files).some((f) => /\.test\.mjs$|^scripts\/(test|fake)-/.test(f)));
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
    const FROM = "chain/docs-agents/rungs.md";
    let mini: string;
    let lock: PreviousInstall | undefined;
    let commit = 0;
    const put = (root: string, rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    };
    beforeEach(() => {
      mini = tempDir("chain-template-");
      lock = undefined;
      commit = 0;
      for (const f of ["worktree.mjs", "verify.mjs", "rungs-stop-hook.mjs", "skills-vendor.mjs"]) put(mini, `chain/${f}`, "x\n");
      for (const f of ["CLAUDE.md", "AGENTS.md", "worktree.config.json"]) put(mini, `chain/templates/${f}`, `${f} 1\n`);
    });

    const project = (text: string) => put(target, RUNGS, text);
    const doc = () => (fs.existsSync(path.join(target, RUNGS)) ? read(target, RUNGS) : null);
    const remove = () => fs.rmSync(path.join(target, RUNGS));
    /** Install the template with this text for rungs.md, as commit "1", "2", ... and carry the lock over. */
    const install = (text: string, repo: string | null = "o/r", history?: (from: string) => string[]) => {
      put(mini, FROM, text);
      const r = installChain(mini, target, lock, repo, history);
      lock = { sha: String(++commit), chain: r.files, starters: r.starterLock, repo: r.repo };
      const outcome = (["written", "updated", "current", "kept", "deleted"] as const).find((k) => r.starters[k].includes(RUNGS));
      const stale = r.starters.stale.find((x) => x.to === RUNGS);
      return stale ? `stale since ${stale.since}` : outcome;
    };

    it("upgrades one the project never touched, CRLF checkout or not", () => {
      assert.equal(install("a\n"), "written");
      assert.equal(install("a\n"), "current");
      project("a\r\n");
      assert.equal(install("b\n"), "updated");
      assert.equal(doc(), "b\n");
    });

    it("upgrades CLAUDE.md and AGENTS.md the same way, but never worktree.config.json: it is settings, not a doc", () => {
      install("a\n");
      for (const f of ["CLAUDE.md", "AGENTS.md", "worktree.config.json"]) put(mini, `chain/templates/${f}`, `${f} 2\n`);
      install("a\n");
      assert.equal(read(target, "CLAUDE.md"), "CLAUDE.md 2\n");
      assert.equal(read(target, "AGENTS.md"), "AGENTS.md 2\n");
      assert.equal(read(target, "worktree.config.json"), "worktree.config.json 1\n");
    });

    it("keeps an edited one, and names it only once the template has moved", () => {
      install("a\n");
      project("a, ours\n");
      assert.equal(install("a\n"), "kept");
      assert.equal(install("b\n"), "stale since 1");
      assert.equal(doc(), "a, ours\n");
    });

    it("names it on every install until the project edits it, and from the same start when the template moves again", () => {
      install("a\n");
      project("a, ours\n");
      install("b\n");
      assert.equal(install("b\n"), "stale since 1");
      project("a, ours, unrelated\n");
      assert.equal(install("b\n"), "kept");
      assert.equal(install("b\n"), "kept");
      assert.equal(install("c\n"), "stale since 1", "nothing shows that the edit was the merge");
    });

    it("starts afresh once the file is the template's text", () => {
      install("a\n");
      project("a, ours\n");
      install("b\n");
      project("b\n");
      assert.equal(install("b\n"), "current");
      assert.equal(install("c\n"), "updated");
      project("c, ours\n");
      assert.equal(install("d\n"), "stale since 4");
    });

    it("names one that may hold template text since taken back", () => {
      install("a\n");
      project("a, ours\n");
      install("b\n");
      project("b, ours\n");
      assert.equal(install("b\n"), "kept");
      assert.equal(install("a\n"), "stale since 1");
    });

    it("upgrades one put back to the text it started from", () => {
      install("a\n");
      project("a, ours\n");
      install("b\n");
      project("a\n");
      assert.equal(install("b\n"), "updated");
    });

    it("leaves a deleted one deleted, and judges it as before if it is restored", () => {
      install("a\n");
      remove();
      assert.equal(install("b\n"), "deleted");
      assert.equal(install("b\n"), "deleted");
      assert.equal(doc(), null);
      project("a, ours\n");
      assert.equal(install("b\n"), "stale since 1");
      remove();
      install("b\n");
      project("a, ours\n");
      assert.equal(install("b\n"), "stale since 1");
      remove();
      install("b\n");
      project("a\n");
      assert.equal(install("b\n"), "updated", "restored unedited");
    });

    it("keeps the repo name an earlier install used when this checkout has no GitHub origin", () => {
      assert.equal(install("on {{repo}}\n", "acme/widgets"), "written");
      assert.equal(install("on {{repo}}\n", null), "current");
      assert.equal(install("on {{repo}}, more\n", null), "updated");
      assert.equal(doc(), "on acme/widgets, more\n");
    });

    it("with nothing in the lock, upgrades any text the template once shipped, whichever name filled it", () => {
      const history = () => ["newer {{repo}}\r\n", "oldest {{repo}}\n"];
      for (const [text, want] of [["oldest o/r\n", "updated"], ["newer <owner>/<repo>\n", "updated"], ["oldest o/r, ours\n", "stale since null"]] as const) {
        lock = undefined;
        project(text);
        assert.equal(install("now {{repo}}\n", "o/r", history), want, text);
      }
      assert.equal(doc(), "oldest o/r, ours\n");
      assert.equal(install("now {{repo}}\n", "o/r", history), "stale since null", "and names the edited one again");
    });

    it("upgrades an untouched one that held the repo's name to a text that holds none", () => {
      const now = "Issues live on the repo `origin` names.\n";
      install("Issues live on `{{repo}}`.\n", "acme/widgets");
      assert.equal(doc(), "Issues live on `acme/widgets`.\n");
      assert.equal(install(now, "acme/widgets"), "updated");
      assert.equal(doc(), now);
    });

    it("trusts the lock over history: a project that went back to an older text chose it", () => {
      install("b\n");
      project("a\n");
      assert.equal(install("c\n", "o/r", () => ["a\n"]), "stale since 1");
    });

    it("removes one the template retired, unless it was edited", () => {
      put(mini, "chain/docs-agents/gone.md", "x\n");
      put(mini, "chain/docs-agents/edited.md", "x\n");
      install("a\n");
      put(target, "docs/agents/edited.md", "ours\n");
      fs.rmSync(path.join(mini, "chain/docs-agents/gone.md"));
      fs.rmSync(path.join(mini, "chain/docs-agents/edited.md"));
      const r = installChain(mini, target, lock, "o/r");
      assert.deepEqual(r.removed, ["docs/agents/gone.md"]);
      assert.equal(read(target, "docs/agents/edited.md"), "ours\n");
      assert.match(r.warnings.join("\n"), /docs\/agents\/edited\.md.*edited locally/);
    });
  });

  it("writes no repo name into any starter: a repo that is itself a template passes them on", () => {
    const named = installChain(template, target, undefined, "acme/widgets");
    const starters = Object.keys(named.starterLock);
    assert.ok(starters.includes("docs/agents/issue-tracker.md"));
    for (const rel of starters) assert.doesNotMatch(read(target, rel), /acme\/widgets|Herman-Adu\/|\{\{repo\}\}|<owner>\/<repo>/, rel);
  });

  it("merges the Stop hook into existing settings, keeps the rest, and is idempotent", () => {
    fs.mkdirSync(path.join(target, ".claude"));
    fs.writeFileSync(path.join(target, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["Bash(gh api:*)"] }, hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] } }));
    assert.equal(installChain(template, target, undefined, null).settings, "merged");
    const s = JSON.parse(read(target, ".claude/settings.json"));
    assert.equal(s.hooks.Stop.length, 2);
    assert.equal(installChain(template, target, undefined, null).settings, "unchanged");
  });

  /** The commands an unattended `/factory run` needs after its first turn, when the skill's own grant is gone. */
  const FACTORY_COMMANDS = ["Bash(node factory/bin/job.ts:*)", "Bash(node factory/bin/gate.ts:*)", "Bash(node scripts/worktree.mjs name:*)", "Bash(node scripts/worktree.mjs create:*)"];
  const settingsNow = () => JSON.parse(read(target, ".claude/settings.json"));

  it("allows the factory's commands for the whole session in a repo with no settings", () => {
    assert.equal(installChain(template, target, undefined, null).settings, "written");
    assert.deepEqual(settingsNow().permissions, { allow: FACTORY_COMMANDS });
  });

  it("adds the factory's allow rules to the project's own permissions, keeps those, and is idempotent", () => {
    fs.mkdirSync(path.join(target, ".claude"));
    const own = { defaultMode: "acceptEdits", deny: ["Read(.env)"], allow: ["Bash(gh api:*)", FACTORY_COMMANDS[1]] };
    fs.writeFileSync(path.join(target, ".claude/settings.json"), JSON.stringify({ permissions: own }));
    assert.equal(installChain(template, target, undefined, null).settings, "merged");
    assert.deepEqual(settingsNow().permissions, { ...own, allow: [...own.allow, FACTORY_COMMANDS[0], FACTORY_COMMANDS[2], FACTORY_COMMANDS[3]] });
    assert.equal(installChain(template, target, undefined, null).settings, "unchanged");
  });

  it("refuses unreadable settings instead of replacing them", () => {
    fs.mkdirSync(path.join(target, ".claude"));
    fs.writeFileSync(path.join(target, ".claude/settings.json"), "{ not json");
    assert.throws(() => installChain(template, target, undefined, null), /not valid JSON/);
  });

  it("refuses settings it cannot merge into, whatever their shape", () => {
    fs.mkdirSync(path.join(target, ".claude"));
    for (const bad of ["null", "[]", '{"hooks":{"Stop":{}}}', '{"hooks":3}', '{"hooks":{"Stop":[null]}}', '{"hooks":{"Stop":[{"hooks":{}}]}}', '{"hooks":{"Stop":[{"hooks":[null]}]}}', '{"permissions":[]}', '{"permissions":{"allow":"Read"}}']) {
      fs.writeFileSync(path.join(target, ".claude/settings.json"), bad);
      assert.throws(() => installChain(template, target, undefined, null), /not shaped so .* can be merged/, bad);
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
    const shared = tempDir("chain-shared-");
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

  it("keeps a starter that is a link, and never writes through it", (ctx) => {
    fs.writeFileSync(path.join(target, "CLAUDE.md"), "ours\n");
    try {
      fs.symlinkSync("CLAUDE.md", path.join(target, "AGENTS.md"), "file");
    } catch {
      return ctx.skip("cannot create a symlink here");
    }
    const r = installChain(template, target, undefined, null);
    assert.ok(r.starters.kept.includes("AGENTS.md"));
    assert.ok(!("AGENTS.md" in r.starterLock));
    assert.ok(fs.lstatSync(path.join(target, "AGENTS.md")).isSymbolicLink());
    assert.equal(read(target, "CLAUDE.md"), "ours\n");
  });

  it("never removes a retired file that sits behind a symlinked directory", (ctx) => {
    const outside = tempDir("chain-outside-");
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
  // install copies factory/ and the chain's owned files into a target, and nothing from chain/ itself,
  // so an import of anything else is unresolved there.
  const shipped = new Set(chainFiles(template).filter((f) => f.kind === "owned").map((f) => f.to));
  const importsOf = (file: string) =>
    [...read(file).matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']*)["']/g)].map((m) => path.relative(template, path.resolve(path.dirname(file), m[1]!)).replaceAll("\\", "/"));

  it("factory code imports only from factory/ and from what the chain ships to scripts/", () => {
    for (const dir of ["factory/src", "factory/bin", "factory/dashboard"]) {
      for (const name of fs.readdirSync(path.join(template, dir))) {
        for (const to of importsOf(path.join(template, dir, name))) {
          assert.ok(to.startsWith("factory/") || (to.startsWith("scripts/") && shipped.has(to)), `${dir}/${name} imports ${to}`);
        }
      }
    }
  });

  it("the config the engine returns is the one config.d.mts declares: tsc checks this literal, the run checks the engine", () => {
    const declared: Required<ChainConfig> = {
      schemaVersion: 1, base: "main", copy: [], postSetup: [], review: "copilot", requiredChecks: ["verify", "conventions"], checksTimeoutMinutes: null, mergeMethodCommand: null, verify: { steps: ["test"], env: {} },
      devServer: { command: ["x"], port: 3000, health: "/", expect: 200 }, devServers: null, environment: null, appPaths: null,
    };
    assert.deepEqual(parseConfig({ schemaVersion: 1, devServer: { command: ["x"], port: 3000 }, verify: { steps: ["test"] } }), declared);
    const several: Required<ChainConfig> = {
      ...declared, devServer: null, devServers: { command: ["x"], services: [{ name: "web", port: 3000, health: "/", expect: 200 }] },
      environment: { start: ["a"], stop: ["b"], status: ["c"], paths: ["docker/**"] }, appPaths: ["web/**"], mergeMethodCommand: ["d"],
    };
    assert.deepEqual(parseConfig({ schemaVersion: 1, devServers: { command: ["x"], services: [{ name: "web", port: 3000 }] }, environment: several.environment, appPaths: ["web/**"], mergeMethodCommand: ["d"], verify: { steps: ["test"] } }), several);
  });

  it("the manifest imports nothing: sync makes scripts/ from it, so it must load while scripts/ is missing or broken", () => {
    assert.deepEqual(importsOf(path.join(template, "factory/src/chain-manifest.mjs")), []);
  });
});

describe("the template's own copy of the chain", () => {
  it("drift check names a stale generated doc, and sync would remove it", () => {
    // In a copy: other test files read this repo's docs/ at the same time.
    const copy = tempDir("chain-sync-");
    for (const rel of ["chain", "factory/src", "scripts", ".claude/skills", ".claude/settings.json", "docs/agents"]) fs.cpSync(path.join(template, rel), path.join(copy, rel), { recursive: true });
    const sync = (...args: string[]) => execFileSync("node", ["chain/sync.mjs", ...args], { cwd: copy, encoding: "utf8", stdio: "pipe" });
    sync("--check");
    const stale = path.join(copy, "docs/agents/retired.md");
    fs.writeFileSync(stale, "old\n");
    assert.throws(() => sync("--check"), /stale: docs\/agents\/retired\.md/);
    sync();
    assert.ok(!fs.existsSync(stale));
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

// The stations assume one branch rule and one title rule, and finish-work waits on the checks worktree.config.json names.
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
      const name = branchFromIssue(issue);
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
    const reported = [...jobs("ci.yml"), ...jobs("conventions.yml")];
    for (const name of readConfig(path.join(template, "worktree.config.json")).requiredChecks) assert.ok(reported.includes(name), `no job reports ${name}`);
    assert.ok(!/^    name:/m.test(read(template, ".github/workflows/ci.yml")), "a job `name:` would rename the check");
    assert.ok(!/^    name:/m.test(read(template, ".github/workflows/conventions.yml")), "a job `name:` would rename the check");
  });

  it("CI skips verify on a draft and runs it when the PR is marked ready, which finish-work waits on", () => {
    const wf = read(template, ".github/workflows/ci.yml");
    assert.match(wf, /types: \[opened, synchronize, reopened, ready_for_review\]/);
    assert.match(wf, /^    if: github\.event_name != 'pull_request' \|\| !github\.event\.pull_request\.draft$/m);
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
