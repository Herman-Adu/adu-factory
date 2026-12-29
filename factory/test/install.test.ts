// bin/install, bin/setup, bin/agent and bin/gate run for real, from a committed copy of this checkout into an empty repo. No network:
// the target has no origin, and `gh` is pointed at a closed port, so the doctor's one call to GitHub is a warn.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { fakeGh } from "../../chain/fake-gh.mjs";
import { git, installer, type Installer } from "./install-harness.ts";

const FILE = "factory/addenda/approver.addendum.md";
const RECORD = "factory/addenda/addenda.lock.json";

describe("an installed repo", () => {
  let h: Installer;
  let tmp = "";
  let template = "";
  let target = "";
  let first = "";
  const node = (cwd: string, ...args: string[]) => h.node(cwd, args);
  const install = (...args: string[]) => h.install(target, args);
  const at = (rel: string) => path.join(target, rel);
  const lock = () => JSON.parse(fs.readFileSync(at("factory.lock.json"), "utf8")) as { addenda?: Record<string, string>; starters?: Record<string, { text: string | null }>; sha: string };
  const recorded = () => (JSON.parse(fs.readFileSync(at(RECORD), "utf8")) as { addenda: Record<string, string> }).addenda;

  before(() => {
    h = installer();
    ({ tmp, template } = h);
    target = h.repo("target", { [FILE]: "- The booking calendar.\n" });
    first = install().out;
  });
  after(() => h.cleanup());

  it("pins the addendum in the project's own record, not in the lock, and leaves its text alone; a re-install says when it pins a changed one", () => {
    assert.match(first, /claude 2\.1\.400/);
    assert.match(first, /ok {3}addenda: 1 project addendum matches factory\/addenda\/addenda\.lock\.json/);
    const pinned = recorded();
    assert.equal(lock().addenda, undefined);
    assert.deepEqual(Object.keys(pinned), ["approver.addendum.md"]);
    assert.equal(fs.readFileSync(at(FILE), "utf8"), "- The booking calendar.\n");

    fs.writeFileSync(at(FILE), "- The opening hours.\n");
    assert.match(install().out, /approver\.addendum\.md: changed since it was pinned/);
    assert.notDeepEqual(recorded(), pinned);
    assert.doesNotMatch(install().out, /pinned factory\/addenda as it is now/);
  });

  it("a re-install moves the hashes an older lock held to the project's record, and still says which addendum had changed", () => {
    const asBefore = (addenda: Record<string, string>) => {
      fs.writeFileSync(at("factory.lock.json"), JSON.stringify({ ...lock(), addenda }));
      fs.rmSync(at(RECORD));
    };
    const pinned = recorded();
    asBefore(pinned);
    const dry = install("--dry-run").out;
    assert.match(dry, /added \(\d+\):[^]*?\n  factory\/addenda\/addenda\.lock\.json\n/);
    assert.ok(!fs.existsSync(at(RECORD)));
    const { out } = install();
    assert.match(out, /ok {3}addenda: 1 project addendum matches/);
    assert.doesNotMatch(out, /pinned factory\/addenda as it is now/);
    assert.deepEqual(recorded(), pinned);
    assert.equal(lock().addenda, undefined);

    asBefore({ "approver.addendum.md": "0".repeat(64) });
    assert.match(install().out, /pinned factory\/addenda as it is now: approver\.addendum\.md: changed since it was pinned/);
    assert.deepEqual(recorded(), pinned);
  });

  it("a re-install that cannot write the record leaves the older lock, hashes and all", () => {
    const good = { lock: fs.readFileSync(at("factory.lock.json"), "utf8"), record: fs.readFileSync(at(RECORD), "utf8") };
    const older = JSON.stringify({ ...lock(), addenda: recorded() });
    fs.writeFileSync(at("factory.lock.json"), older);
    fs.writeFileSync(at(RECORD), "{");
    fs.chmodSync(at(RECORD), 0o444);
    const { out, code } = install();
    assert.equal(code, 1);
    assert.match(out, /addenda\.lock\.json[^\n]*Nothing was changed/);
    assert.equal(fs.readFileSync(at("factory.lock.json"), "utf8"), older);
    assert.equal(fs.readFileSync(at(RECORD), "utf8"), "{");
    fs.chmodSync(at(RECORD), 0o666);
    fs.writeFileSync(at("factory.lock.json"), good.lock);
    fs.writeFileSync(at(RECORD), good.record);
  });

  describe("a client repo, which got the files through its template and never runs install", () => {
    const LOCK = "factory.lock.json";
    let client = "";
    const text = (rel: string) => fs.readFileSync(path.join(client, rel), "utf8");
    const setup = () => node(client, "factory/bin/setup.ts");
    const status = () => git(client, "status", "--porcelain", "-uall").trim();

    before(() => {
      client = h.repo("client");
      // What a sync brings: everything but what the client owns, the template's addendum and its record.
      fs.cpSync(target, client, { recursive: true, filter: (from) => ![".git", "factory/addenda", "factory/jobs"].includes(path.relative(target, from).replaceAll("\\", "/")) });
      git(client, "add", "-A");
      git(client, "commit", "-qm", "sync");
    });

    it("has no addendum of its own at first, and the template's is not missed", () => {
      const { out } = setup();
      assert.match(out, /ok {3}addenda: no project addenda/);
      assert.equal(node(client, "factory/bin/agent.ts", "check").code, 0);
      assert.match(node(client, "factory/bin/agent.ts", "pin").out, /no addenda to pin/);
      assert.equal(status(), "", "nothing was written");
    });

    it("passes with its own addendum and the template's lock unchanged, and a second run changes nothing", () => {
      const shipped = text(LOCK);
      fs.mkdirSync(path.join(client, "factory/addenda"));
      fs.writeFileSync(path.join(client, "factory/addenda/builder.addendum.md"), "- Use our date helper.\n");
      assert.match(node(client, "factory/bin/doctor.ts").out, /FAIL addenda: [^\n]*builder\.addendum\.md: on disk but not in/);

      const { out, code } = setup();
      assert.match(out, /setup: pinned factory\/addenda as it is now: builder\.addendum\.md/);
      assert.match(out, /ok {3}addenda: 1 project addendum matches/);
      assert.match(out, /ok {3}chain-edited/);
      assert.match(out, /labels were not set up \(no GitHub origin\)/);
      assert.equal(code, 1);
      assert.equal(node(client, "factory/bin/agent.ts", "check").code, 0);
      assert.equal(text(LOCK), shipped);
      assert.deepEqual(status().split("\n"), [`?? ${RECORD}`, "?? factory/addenda/builder.addendum.md"], "it wrote its record and no shipped file");

      const record = text(RECORD);
      const again = setup().out;
      assert.doesNotMatch(again, /pinned factory\/addenda as it is now/);
      assert.equal(text(RECORD), record);
      assert.equal(status().split("\n").length, 2);
    });

    it("exits 0 once the repo is right, having created the labels on GitHub, and creates none the second time", () => {
      const put = (rel: string, body: string) => { fs.mkdirSync(path.dirname(path.join(client, rel)), { recursive: true }); fs.writeFileSync(path.join(client, rel), body); };
      put("package.json", JSON.stringify({ scripts: { typecheck: "tsc", test: "node --test", verify: "node scripts/verify.mjs", "skills:check": "node scripts/skills-vendor.mjs check", "skills:pull": "node scripts/skills-vendor.mjs pull" }, dependencies: { zod: "4" } }));
      put(".nvmrc", "26\n");
      put(".github/workflows/ci.yml", fs.readFileSync(path.join(import.meta.dirname, "../../.github/workflows/ci.yml"), "utf8"));
      git(client, "remote", "add", "origin", "https://github.com/acme/client.git");
      const made = path.join(tmp, "labels.txt");
      fs.writeFileSync(made, "bug\n");
      const gh = fakeGh(tmp, `const fs = process.getBuiltinModule("node:fs");
if (args.includes("POST")) {
  if (args[3] !== "repos/acme/client/labels") throw new Error(call);
  fs.appendFileSync(${JSON.stringify(made)}, args.at(-1).replace("name=", "") + "\\n");
  return "{}";
}
const route = args.at(-1);
const page = (body) => JSON.stringify([body]);
if (route.startsWith("repos/acme/client/labels")) return page(fs.readFileSync(${JSON.stringify(made)}, "utf8").trim().split("\\n").map((name) => ({ name })));
if (route.includes("/compare/")) return page({ ahead_by: 0 });
if (route === "repos/acme/client") return page({ allow_squash_merge: true });
if (route.includes("/rules/branches/")) return page([]);
if (route.endsWith("/protection")) return page({ enforce_admins: { enabled: true } });
if (route.includes("/branches/")) return page({ protected: true, protection: { required_status_checks: { contexts: ["verify", "conventions"], checks: [] } } });
throw new Error("unexpected: " + call);`);
      const run = () => node(client, ...gh, "factory/bin/setup.ts");
      const first = run();
      assert.doesNotMatch(first.out, /FAIL/);
      assert.equal(first.code, 0, first.out);
      assert.match(first.out, /created the label\(s\) ready-for-factory, needs-info, needs-human, no-diff/);
      const have = "bug\nready-for-factory\nneeds-info\nneeds-human\nno-diff\n";
      assert.equal(fs.readFileSync(made, "utf8"), have);
      const second = run();
      assert.equal(second.code, 0);
      assert.match(second.out, /setup: the labels [^\n]* already exist/);
      assert.equal(fs.readFileSync(made, "utf8"), have);
      git(client, "remote", "remove", "origin");
      const none = run();
      assert.doesNotMatch(none.out, /FAIL/, "the doctor only warns");
      assert.equal(none.code, 1, "the labels are what it is for");
    });

    it("refuses a repo with no lock, and writes nothing", () => {
      const shipped = text(LOCK);
      fs.rmSync(path.join(client, LOCK));
      fs.writeFileSync(path.join(client, ".gitignore"), "");
      const { out, code } = setup();
      assert.equal(code, 1);
      assert.match(out, /factory\.lock\.json is missing[^\n]*made from a template/);
      assert.equal(text(".gitignore"), "");
      fs.writeFileSync(path.join(client, LOCK), shipped);
      assert.match(setup().out, /setup: added factory\/jobs\/ to \.gitignore/);
    });
  });

  it("a pnpm repo gets pnpm's commands, and one that does not tell its package manager is refused before anything is written", () => {
    const repo = h.repo("pnpm-target", { "pnpm-lock.yaml": "", "yarn.lock": "" });
    const installHere = () => h.install(repo);
    const r = installHere();
    assert.equal(r.code, 1);
    assert.match(r.out, /pnpm-lock\.yaml and yarn\.lock.*nothing was changed/);
    assert.deepEqual(fs.readdirSync(repo).sort(), [".git", "pnpm-lock.yaml", "yarn.lock"]);

    fs.rmSync(path.join(repo, "yarn.lock"));
    const { out } = installHere();
    const json = (rel: string) => JSON.parse(fs.readFileSync(path.join(repo, rel), "utf8"));
    assert.deepEqual(json("worktree.config.json").postSetup, [["pnpm", "install", "--frozen-lockfile", "--prefer-offline"]]);
    assert.deepEqual(json("factory/checks.json").checks.map((c: { command: string }) => c.command), ["pnpm run typecheck", "pnpm run test"]);
    assert.match(out, /runs `pnpm install --frozen-lockfile` then `pnpm run verify`/);
    assert.match(out, /ok {3}package-manager: the repo uses pnpm/);
    for (const rel of ["worktree.config.json", "factory/checks.json"]) assert.match(installHere().out, new RegExp(`kept ${rel}`));
  });

  it("an npm repo with no scripts gets the template's own checks, none marked as the tests", () => {
    const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
    const own = read(path.join(template, "factory/checks.json"));
    for (const c of own.checks) delete c.runsTests;
    assert.deepEqual(read(at("factory/checks.json")), own);
    assert.match(first, /runs `npm ci` then `npm run verify`/);
  });

  it("a re-install upgrades the station docs nobody edited and names each edited one that is behind", () => {
    const RUNGS = "docs/agents/rungs.md";
    const LABELS = "docs/agents/triage-labels.md";
    const old = { rungs: fs.readFileSync(at(RUNGS), "utf8"), labels: fs.readFileSync(at(LABELS), "utf8") };
    const oldSha = lock().sha;
    fs.appendFileSync(at(LABELS), "Our own label.\n");
    for (const f of ["rungs.md", "triage-labels.md"]) fs.appendFileSync(path.join(template, "chain/docs-agents", f), "A new rule.\n");
    git(template, "commit", "-qam", "new rules");

    const { out } = install();
    assert.match(out, /updated docs\/agents\/rungs\.md/);
    assert.match(fs.readFileSync(at(RUNGS), "utf8"), /A new rule\.\n$/);
    assert.match(out, /docs\/agents\/triage-labels\.md may be stale/);
    assert.ok(out.includes(`diff ${oldSha} ${lock().sha} -- chain/docs-agents/triage-labels.md`), "it says how to see what changed");
    assert.equal(fs.readFileSync(at(LABELS), "utf8"), `${old.labels}Our own label.\n`);

    // Overlooked once, it is named again, still from the version it was last in line with.
    assert.ok(install().out.includes(`diff ${oldSha} ${lock().sha} -- chain/docs-agents/triage-labels.md`));
    fs.appendFileSync(at(LABELS), "Another.\n");
    assert.match(install().out, /kept docs\/agents\/triage-labels\.md \(the project's own, edited since it was named as possibly stale\)/);
    fs.writeFileSync(at(LABELS), `${old.labels}Our own label.\n`);

    // A lock from before starters were hashed: the template's own history tells the old text from an edit.
    const { starters, ...before } = lock();
    assert.ok(starters?.[RUNGS]);
    fs.writeFileSync(at("factory.lock.json"), JSON.stringify(before));
    fs.writeFileSync(at(RUNGS), old.rungs);
    const again = install().out;
    assert.match(again, /updated docs\/agents\/rungs\.md/);
    assert.match(again, /docs\/agents\/triage-labels\.md may be stale.*git diff --no-index/);
    assert.equal(fs.readFileSync(at(LABELS), "utf8"), `${old.labels}Our own label.\n`);
    assert.deepEqual(lock().starters?.[RUNGS], { text: starters[RUNGS].text });
    fs.writeFileSync(at(LABELS), old.labels);
  });

  it("agent.ts check fails on an unpinned edit in the checkout it is run from, and passes once it is pinned", () => {
    git(target, "add", "-A");
    git(target, "commit", "-qm", "installed");
    const wt = path.join(tmp, "wt");
    git(target, "worktree", "add", "-q", wt);
    fs.writeFileSync(path.join(wt, FILE), "- The price list.\n");
    const check = () => node(wt, "factory/bin/agent.ts", "check");
    assert.match(check().out, /approver\.addendum\.md: changed since it was pinned/);
    assert.equal(check().code, 1);
    assert.equal(node(wt, "factory/bin/agent.ts", "pin").code, 0);
    assert.equal(check().code, 0);
    assert.equal(node(target, "factory/bin/agent.ts", "check").code, 0, "the main checkout is untouched");
  });

  it("bin/gate refuses while another gate of the same job runs, and leaves that one's lock alone", () => {
    assert.equal(node(target, "factory/bin/job.ts", "init", "7", "docs").code, 0);
    const held = at("factory/jobs/issue-7/gate.lock");
    fs.writeFileSync(held, JSON.stringify({ pid: process.pid }));
    const r = node(target, "factory/bin/gate.ts", "7", target);
    assert.equal(r.code, 3, "1 would send the job back to build for checks that never ran");
    assert.match(r.out, /another run holds .*gate\.lock/);
    assert.ok(fs.existsSync(held));
    fs.rmSync(held);
    node(target, "factory/bin/gate.ts", "7", target);
    assert.ok(!fs.existsSync(held), "a gate that ends, however it ends, releases its own lock");
  });

  describe("a repo from when the factory had its own worktree engine", () => {
    const OLD = "factory/worktree.json";
    const CONFIG = "worktree.config.json";
    const RETIRED = ["factory/bin/worktree.ts", "factory/src/worktree.ts", "factory/src/sweep.ts", "factory/src/guard.ts"];
    const config = () => JSON.parse(fs.readFileSync(at(CONFIG), "utf8")) as Record<string, unknown>;
    const refused = (why: RegExp) => {
      const before = fs.readFileSync(at("factory.lock.json"), "utf8");
      const r = install();
      assert.equal(r.code, 1);
      assert.match(r.out, why);
      assert.equal(fs.readFileSync(at("factory.lock.json"), "utf8"), before, "nothing was changed");
    };

    it("gets no factory/worktree.json on a first install", () => assert.ok(!fs.existsSync(at(OLD))));

    it("loses the unedited starter and the retired engine files, and is told which setting no longer applies", () => {
      fs.writeFileSync(at(OLD), JSON.stringify({ base: "main", copy: [".env.local", ".env"], postSetup: [["npm", "ci", "--prefer-offline"]], devServer: null }, null, 2));
      for (const f of RETIRED) fs.writeFileSync(at(f), "// old\n");
      const stopped = install();
      assert.equal(stopped.code, 1, "their text is none this template's history holds");
      for (const f of RETIRED) assert.ok(stopped.out.includes(`  ${f}\n    the template no longer has it`), f);
      const { out } = install(...RETIRED.flatMap((f) => ["--accept", f]));
      assert.match(out, /removed factory\/worktree\.json/);
      assert.match(out, /"copy" is \["\.env\.local","\.env"\], but worktree\.config\.json has \[\]/);
      for (const f of [OLD, ...RETIRED]) assert.ok(!fs.existsSync(at(f)), f);
    });

    it("loses one that says the same as worktree.config.json", () => {
      const { postSetup } = config();
      fs.writeFileSync(at(OLD), JSON.stringify({ postSetup }));
      assert.match(install().out, /removed factory\/worktree\.json/);
      assert.ok(!fs.existsSync(at(OLD)));
    });

    it("is refused while the two differ, naming each difference, before anything is changed", () => {
      fs.writeFileSync(at(OLD), JSON.stringify({ base: "develop", copy: [".env"] }));
      refused(/"base" is "develop"[^]*"copy" is \["\.env"\][^]*"postSetup" is \[\]/);
      assert.ok(fs.existsSync(at(OLD)));
      fs.rmSync(at(OLD));
    });

    it("is refused when worktree.config.json has a key the engine does not know", () => {
      const kept = fs.readFileSync(at(CONFIG), "utf8");
      fs.writeFileSync(at(CONFIG), JSON.stringify({ ...config(), devserver: null }));
      refused(/worktree\.config\.json: unknown key "devserver"/);
      fs.writeFileSync(at(CONFIG), kept);
    });
  });

  it("refuses an addendum for an agent that does not exist, before it changes anything", () => {
    const stray = at("factory/addenda/aprover.addendum.md");
    fs.writeFileSync(stray, "x");
    const before = fs.readFileSync(at("factory.lock.json"), "utf8");
    const r = install();
    assert.equal(r.code, 1);
    assert.match(r.out, /no agent named "aprover"/);
    assert.equal(fs.readFileSync(at("factory.lock.json"), "utf8"), before);
    fs.rmSync(stray);
  });
});
