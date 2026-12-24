// What install refuses to replace, and what the dry run says, with bin/install run for real over repos that already
// have skills of their own.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { acceptedPath } from "../src/install-plan.ts";
import { git, insteadOf, installer, type Installer } from "./install-harness.ts";

const STATION = ".claude/skills/start-work/SKILL.md";
const TDD = ".claude/skills/tdd/SKILL.md";
const GATE = "factory/src/gate.ts";
const UPSTREAM = "https://github.com/mattpocock/skills.git";

/** Every file of a repo but git's own, with its text. */
const snapshot = (dir: string) => Object.fromEntries(
  fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name))
    .filter((f) => !path.relative(dir, f).startsWith(".git" + path.sep)).sort().map((f) => [path.relative(dir, f), fs.readFileSync(f, "utf8")]));

/** The lines listed under the heading that starts so, each without its indent. */
function section(out: string, heading: string): string[] {
  const lines = out.split(/\r?\n/);
  const at = lines.findIndex((l) => l.startsWith(heading));
  if (at === -1) return [];
  const end = lines.findIndex((l, i) => i > at && !l.startsWith("  "));
  return lines.slice(at + 1, end).map((l) => l.trim());
}

describe("install over what a repo already has", () => {
  let h: Installer;
  before(() => { h = installer(); });
  after(() => h.cleanup());
  const text = (rel: string) => fs.readFileSync(path.join(h.template, rel), "utf8");
  const refused = (target: string, args: string[], why: RegExp, env?: Record<string, string>) => {
    const was = snapshot(target);
    const r = h.install(target, args, env);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, why);
    assert.deepEqual(snapshot(target), was, "nothing was written");
    return r.out;
  };

  it("refuses an argument it does not know, a missing target and a second one", () => {
    const target = h.repo("args");
    refused(target, ["--dryrun"], /Unknown option '--dryrun'[^]*usage: install/);
    refused(target, ["other"], /one target repo, not 2/);
    assert.match(h.node(target, [path.join(h.template, "factory/bin/install.ts")]).out, /no target repo given/);
  });

  it("the dry run writes nothing and lists what is added, replaced and kept, what stays behind and what it proposes", () => {
    const target = h.repo("dry", {
      "CLAUDE.md": "ours\n",
      "package.json": JSON.stringify({ scripts: { verify: "npm run lint", lint: "eslint .", test: "node --test" }, dependencies: {} }),
      "apps/cms/package.json": JSON.stringify({ dependencies: { "@strapi/strapi": "5" } }),
      [STATION]: "Run `./scripts/create.sh`, then scripts/missing.sh and scripts/verify.mjs.\n`$(git rev-parse --show-toplevel)/scripts/root.sh`, .\\scripts\\win.ps1\n",
      ".claude/skills/start-work/old-notes.md": "x\n",
      ".claude/commands/make-pr.md": "sh \"$ROOT/scripts/pr.sh\" and docs/scripts/other.sh\n",
      "scripts/pr.sh": "x\n",
      "scripts/root.sh": "x\n",
      "scripts/win.ps1": "x\n",
      "scripts/create.sh": "x\n",
      "scripts/other.sh": "x\n",
      "scripts/worktree/dev.sh": "x\n",
      [TDD]: text("chain/vendor/skills/tdd/SKILL.md"),
    });
    git(target, "add", "-A");
    // An older version of ours: committed in the template, then changed.
    const old = "factory/src/clock.ts";
    fs.mkdirSync(path.join(target, "factory/src"), { recursive: true });
    fs.writeFileSync(path.join(target, old), text(old).replaceAll("\n", "\r\n"));
    fs.appendFileSync(path.join(h.template, old), "// newer\n");
    git(h.template, "commit", "-qam", "newer");

    const out = refused(target, ["--dry-run"], /the install would stop[^]*start-work\/SKILL\.md/);
    const { code, out: accepted } = h.install(target, ["--dry-run", "--accept", ".claude\\skills\\start-work\\"]);
    assert.equal(code, 0, accepted);
    assert.deepEqual(section(accepted, "replaced or removed because you accepted it"), [STATION]);
    for (const o of [out, accepted]) {
      const added = section(o, "added");
      for (const f of ["scripts/worktree.mjs", GATE, "factory/agents/approver.agent.md", "AGENTS.md", "worktree.config.json", "factory/config.json", ".claude/settings.json", "factory.lock.json"]) assert.ok(added.includes(f), f);
      for (const f of [TDD, STATION, old, "CLAUDE.md"]) assert.ok(!added.includes(f), f);
      assert.deepEqual(section(o, "replaced: differs"), [old]);
      assert.match(section(o, "kept, the project's own").join("\n"), /^CLAUDE\.md \(may be stale/);
      assert.deepEqual(section(o, "left behind"), [".claude/commands/make-pr.md", ".claude/skills/start-work/old-notes.md", "scripts/create.sh", "scripts/pr.sh", "scripts/root.sh", "scripts/win.ps1", "scripts/worktree/dev.sh"]);
      assert.deepEqual(section(o, "package.json scripts whose name"), ['"verify" is now "npm run lint", and the chain needs "node scripts/verify.mjs"']);
      assert.match(o, /proposed worktree\.config\.json[^]*"steps": \[\s+"lint",\s+"test"\s+\]/);
      assert.match(o, /proposed factory\/config\.json[^]*"strapi-schema"/);
    }
  });

  it("a first install stops at an edited skill and names it, until it is accepted by name", () => {
    const target = h.repo("first", { [STATION]: "ours\n", [TDD]: `${text("chain/vendor/skills/tdd/SKILL.md")}Our rule.\n` });
    const out = refused(target, [], /stopped, nothing was changed/);
    for (const rel of [STATION, TDD]) assert.ok(out.includes(`  ${rel}\n    git diff --no-index`), rel);
    assert.match(out, /history of the vendored skills could not be read[^\n]*tdd\/SKILL\.md/, "offline, it says that it may be only an older version");

    refused(target, ["--accept", ".claude/skills"], /and these are neither: \.claude\/skills$/m);
    refused(target, ["--accept", STATION, "--accept", TDD, "--accept", ".claude/skills/tdd/SKIL.md"], /and these are neither: \.claude\/skills\/tdd\/SKIL\.md$/m);
    refused(target, ["--accept", STATION], /tdd\/SKILL\.md\n/);
    const done = h.install(target, ["--accept", STATION, "--accept", ".claude/skills/tdd"]);
    assert.match(done.out, /pinned [0-9a-f]{12}/);
    assert.equal(fs.readFileSync(path.join(target, STATION), "utf8"), text("chain/skills/start-work/SKILL.md"));
    assert.equal(fs.readFileSync(path.join(target, TDD), "utf8"), text("chain/vendor/skills/tdd/SKILL.md"));
  });

  it("an older version of a vendored skill is replaced, an edited one stops: the upstream's history tells them apart", () => {
    // The upstream moved the skill since; its text then is what counts.
    const upstream = h.repo("upstream", { "tdd/SKILL.md": "An old version.\n" });
    git(upstream, "add", "-A");
    git(upstream, "commit", "-qm", "old");
    fs.writeFileSync(path.join(upstream, "tdd/SKILL.md"), "Newer.\n");
    git(upstream, "commit", "-qam", "new");
    const env = insteadOf(UPSTREAM, upstream);

    const target = h.repo("vendored", { [TDD]: "An old version.\r\n", ".claude/skills/prototype/SKILL.md": "An old version, ours.\n" });
    const out = refused(target, [], /prototype\/SKILL\.md/, env);
    assert.doesNotMatch(out, /tdd\/SKILL\.md|could not be read/);
    fs.rmSync(path.join(target, ".claude/skills/prototype"), { recursive: true });
    assert.deepEqual(section(h.install(target, ["--dry-run"], env).out, "replaced: differs"), [TDD]);
    // The upstream vouches for its own skills only.
    fs.mkdirSync(path.join(target, path.dirname(STATION)), { recursive: true });
    fs.writeFileSync(path.join(target, STATION), "An old version.\n");
    refused(target, [], /start-work\/SKILL\.md/, env);
  });

  it("a re-install stops at an edited owned file and names it: a script, the factory's code, an agent, an agent of the project's own", () => {
    const target = h.repo("again");
    assert.match(h.install(target).out, /pinned/);
    const lock = JSON.parse(fs.readFileSync(path.join(target, "factory.lock.json"), "utf8")) as { factory: Record<string, string> };
    for (const f of [GATE, "factory/bin/install.ts", "factory/dashboard/page.html"]) assert.match(lock.factory[f] ?? "", /^[0-9a-f]{64}$/, f);

    const own = "factory/agents/reviewer-ours.agent.md";
    // Our text, but under a name that was never ours.
    const copy = "factory/agents/reviewer-payments.agent.md";
    fs.copyFileSync(path.join(target, "factory/agents/reviewer-security.agent.md"), path.join(target, copy));
    const edited = ["scripts/worktree.mjs", GATE, "factory/agents/approver.agent.md"];
    for (const f of edited) fs.appendFileSync(path.join(target, f), "// ours\n");
    fs.writeFileSync(path.join(target, own), "ours\n");
    const out = refused(target, [], /never shipped/);
    for (const f of edited) assert.ok(out.includes(`  ${f}\n`), f);
    assert.ok(out.includes(`  ${own}\n    the template no longer has it, so it would be removed`));
    assert.ok(out.includes(`  ${copy}\n`), "a copy of our own agent");
    assert.match(h.node(target, ["factory/bin/doctor.ts"]).out, /FAIL chain-edited: [^\n]*factory\/src\/gate\.ts/);

    assert.match(h.install(target, [...edited, own, copy].flatMap((f) => ["--accept", f])).out, /pinned/);
    for (const f of [GATE, "factory/agents/approver.agent.md"]) assert.equal(fs.readFileSync(path.join(target, f), "utf8"), text(f));
    assert.ok(!fs.existsSync(path.join(target, own)));
    assert.match(h.node(target, ["factory/bin/doctor.ts"]).out, /ok {3}chain-edited/);
  });

  it("takes away code the template dropped, once it is on record and unedited", () => {
    const dropped = ["factory/src/dropped.ts", "factory/src/dropped-edited.ts"];
    for (const f of dropped) fs.writeFileSync(path.join(h.template, f), "// x\n");
    git(h.template, "add", "-A");
    git(h.template, "commit", "-qm", "add");
    const target = h.repo("dropped");
    h.install(target);
    fs.appendFileSync(path.join(target, dropped[1]!), "// ours\n");
    for (const f of dropped) fs.rmSync(path.join(h.template, f));
    git(h.template, "commit", "-qam", "drop");
    const { out } = h.install(target);
    assert.match(out, /removed factory\/src\/dropped\.ts/);
    assert.match(out, /dropped-edited\.ts is no longer shipped but was edited locally/);
    assert.deepEqual(dropped.map((f) => fs.existsSync(path.join(target, f))), [false, true]);
  });

  it("a kept config the new scripts cannot read stops it before anything is written", () => {
    const config = JSON.parse(text("factory/config.json")) as Record<string, unknown>;
    for (const [name, rel, content, why] of [
      ["c1", "worktree.config.json", JSON.stringify({ devServers: [] }), /worktree\.config\.json: "schemaVersion" must be 1/],
      ["c2", "factory/config.json", JSON.stringify({ ...config, queueLabel: 3 }), /config\.json is kept, and the new scripts cannot read it[^]*queueLabel/],
      ["c3", "factory/checks.json", "{", /checks\.json is kept, and the new scripts cannot read it/],
      ["c4", ".claude/settings.json", "{", /settings\.json is not valid JSON/],
    ] as const) refused(h.repo(name, { [rel]: content }), [], why);

    // One stop names all that is wrong, and the dry run still lists the rest.
    const target = h.repo("c5", { "worktree.config.json": "{}", "factory/checks.json": "{", [STATION]: "ours\n" });
    refused(target, [], /"schemaVersion" must be 1|checks\.json is kept/);
    const out = refused(target, ["--dry-run"], /checks\.json is kept[^]*"schemaVersion" must be 1[^]*start-work\/SKILL\.md/);
    assert.ok(section(out, "added").includes("scripts/worktree.mjs"));
    assert.match(out, /proposed in place of the worktree\.config\.json[^]*"verify": \{/);
  });

  it("CI job names that are not the ones `finish` waits for stop it; the config, or a person's word, settles it", () => {
    const ci = "on: pull_request\njobs:\n  build:\n    name: Verify\n    steps: []\n";
    const target = h.repo("ci", { ".github/workflows/ci.yml": ci });
    refused(target, [], /no workflow here reports on a pull request: verify\. The jobs that do report: conventions, Verify\./);
    assert.equal(h.install(target, ["--dry-run", "--accept-check", "verify"]).code, 0);
    fs.writeFileSync(path.join(target, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, requiredChecks: ["Verify"], verify: { steps: ["test"] } }));
    assert.equal(h.install(target, ["--dry-run"]).code, 0);

    // One that never runs on a pull request reports nothing there.
    const deploy = h.repo("ci-push", { ".github/workflows/deploy.yml": "on:\n  push:\n    branches: [main]\njobs:\n  verify:\n    steps: []\n" });
    refused(deploy, [], /on a pull request: verify\./);
    // The project's own conventions.yml is kept, so its job is what counts.
    refused(h.repo("ci-own", { ".github/workflows/conventions.yml": "on: pull_request\njobs:\n  lint:\n    steps: []\n" }), [], /on a pull request: conventions\. The jobs that do report: lint\./);
  });

  it("names every link on a path it writes, and the dry run still lists the rest", (ctx) => {
    const target = h.repo("links", { ".agents/tdd/SKILL.md": "ours\n", ".agents/src/x.ts": "ours\n", ".claude/skills/x/SKILL.md": "x\n", "factory/x": "x\n" });
    try {
      fs.symlinkSync(path.join(target, ".agents/tdd"), path.join(target, ".claude/skills/tdd"), "junction");
      fs.symlinkSync(path.join(target, ".agents/src"), path.join(target, "factory/src"), "junction");
    } catch {
      return ctx.skip("cannot create a symlink here");
    }
    const r = h.install(target, ["--dry-run"]);
    assert.equal(r.code, 1);
    for (const link of ["tdd", "src"]) assert.equal(r.out.match(new RegExp(`[\\\\/]${link} is a symlink`, "g"))?.length, 1, r.out);
    assert.ok(section(r.out, "added").includes("scripts/worktree.mjs"));
    assert.ok(!section(r.out, "added").includes(TDD));
    assert.equal(h.install(target).code, 1);
    assert.equal(fs.readFileSync(path.join(target, ".agents/tdd/SKILL.md"), "utf8"), "ours\n");

    // A link that stands for one file, where install would remove or replace it.
    const own = h.repo("file-links", { "own.ts": "ours\n", "factory/src/x": "x\n", "factory/agents/x": "x\n" });
    const linked = ["factory/src/sweep.ts", "factory/agents/approver.agent.md", "factory/agents/ours.agent.md"];
    for (const rel of linked) fs.symlinkSync(path.join(own, "own.ts"), path.join(own, rel), "file");
    fs.symlinkSync(path.join(own, "gone"), path.join(own, "factory/agents/dangling.agent.md"), "file");
    const { out, code } = h.install(own);
    assert.equal(code, 1);
    for (const rel of [...linked, "factory/agents/dangling.agent.md"]) {
      assert.ok(out.includes(`${path.join(own, rel)} is a symlink`), out);
      assert.ok(fs.lstatSync(path.join(own, rel)).isSymbolicLink());
    }
  });
});

it("an accepted path is the same however it is typed", () => {
  for (const typed of [".claude/skills/tdd", "./.claude/skills/tdd/", ".claude\\skills\\tdd\\"]) assert.equal(acceptedPath(typed), ".claude/skills/tdd");
});
