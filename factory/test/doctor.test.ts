// The doctor's checks, each on its own with a fake probe: no network, no real repo.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  checkAddenda, checkChainEdited, checkCiContract, checkIgnore, checkLabels, checkLockBehind, checkMergeMethod, checkPackage, checkRequiredChecks,
  exitCodeOf, formatFindings, runDoctor, worst, type Probe,
} from "../src/doctor.ts";
import { ensureGitignore, ensureLabels, setupTarget } from "../src/setup.ts";
import { diagnose, realProbe } from "../src/doctor-run.ts";

const sha = (t: string) => crypto.createHash("sha256").update(t).digest("hex");
const fixture = (n: string) => fs.readFileSync(path.join(import.meta.dirname, "fixtures", n), "utf8");
const currentCi = fs.readFileSync(path.join(import.meta.dirname, "../../.github/workflows/ci.yml"), "utf8");

function probe(files: Record<string, string>, gh: (p: string) => unknown = () => { throw new Error("no network in this test"); }, ignored = true): Probe {
  const list = (dir: string) => Object.keys(files).filter((f) => path.posix.dirname(f) === dir).map((f) => path.posix.basename(f));
  return { repo: "o/r", read: (rel) => files[rel] ?? null, list, gh, ignored: () => ignored };
}
const lock = (extra: object = {}) => JSON.stringify({ schemaVersion: 1, template: "T/t", sha: "a".repeat(40), installedAt: "x", ...extra });

describe("ci contract", () => {
  it("fails the ci.yml as it was at 197e870 and says why", () => {
    const f = checkCiContract(fixture("ci-197e870.yml"));
    assert.equal(f.level, "fail");
    assert.match(f.message, /concurrency group has no draft state/);
    assert.doesNotMatch(f.message, /; /, "only the one problem is reported");
  });
  it("passes the current ci.yml", () => assert.equal(checkCiContract(currentCi).level, "ok"));
  it("is not satisfied by the words in comments", () => {
    const f = checkCiContract("# ready_for_review, npm ci, npm run verify, pull_request.draft\non:\n  pull_request:\n    types: [opened]\njobs:\n  verify:\n    steps: []\n");
    assert.equal(f.level, "fail");
    assert.match(f.message, /ready_for_review/);
  });
  it("does not borrow another job's `if` or a group from outside `concurrency`", () => {
    const wf = "on:\n  pull_request:\n    types: [ready_for_review]\njobs:\n  verify:\n    runs-on: x\n    steps:\n      - run: npm ci\n      - run: npm run verify\n  other:\n    if: github.event.pull_request.draft\n    runs-on: x\n";
    const f = checkCiContract(wf);
    assert.match(f.message, /does not skip drafts/);
  });
  it("fails a missing file, and a workflow with no verify job or no ready_for_review", () => {
    assert.equal(checkCiContract(null).level, "fail");
    const f = checkCiContract("on:\n  pull_request:\n    types: [opened]\njobs:\n  build:\n    steps: []\n");
    assert.match(f.message, /no job named `verify`/);
    assert.match(f.message, /ready_for_review/);
  });
});

describe("lock behind", () => {
  const files = { "factory.lock.json": lock() };
  it("is ok at the template's main", () => assert.equal(checkLockBehind(probe(files, () => ({ ahead_by: 0 }))).level, "ok"));
  it("names how far behind", () => {
    const f = checkLockBehind(probe(files, (p) => (assert.match(p, /^repos\/T\/t\/compare\/a{40}\.\.\.main$/), { ahead_by: 7 })));
    assert.equal(f.level, "warn");
    assert.match(f.message, /7 commit\(s\) behind/);
  });
  it("fails without a lock, warns when GitHub cannot be read", () => {
    assert.equal(checkLockBehind(probe({})).level, "fail");
    assert.equal(checkLockBehind(probe(files)).level, "warn");
  });
});

describe("chain edited", () => {
  it("is ok when every hash matches (CRLF read as LF)", () => {
    const f = probe({ "factory.lock.json": lock({ chain: { "scripts/a.mjs": sha("x\ny\n") }, agents: { "b.agent.md": sha("z") } }), "scripts/a.mjs": "x\r\ny\r\n", "factory/agents/b.agent.md": "z" });
    assert.equal(checkChainEdited(f).level, "ok");
  });
  it("fails on an edited or missing file and names it", () => {
    const f = checkChainEdited(probe({ "factory.lock.json": lock({ chain: { "scripts/a.mjs": sha("x"), "scripts/b.mjs": sha("y") } }), "scripts/a.mjs": "edited" }));
    assert.equal(f.level, "fail");
    assert.match(f.message, /scripts\/a\.mjs, scripts\/b\.mjs/);
  });
});

describe("package", () => {
  const scripts = { verify: "node scripts/verify.mjs", "skills:check": "node scripts/skills-vendor.mjs check", "skills:pull": "node scripts/skills-vendor.mjs pull" };
  it("is ok with the scripts, zod and .nvmrc", () => {
    const f = checkPackage(probe({ "package.json": JSON.stringify({ scripts, dependencies: { zod: "^4" } }), ".nvmrc": "26" }));
    assert.deepEqual(f.map((x) => x.level), ["ok", "ok", "ok"]);
  });
  it("fails each of: a missing script, no zod, no .nvmrc", () => {
    const f = checkPackage(probe({ "package.json": JSON.stringify({ scripts: { verify: "node scripts/verify.mjs" } }) }));
    assert.deepEqual(f.map((x) => x.level), ["fail", "fail", "fail"]);
    assert.match(f[0]!.message, /skills:check/);
  });
  it("fails without package.json", () => assert.equal(checkPackage(probe({}))[0]!.level, "fail"));
});

describe("labels, ignore, ruleset, merge method", () => {
  const config = { queueLabel: "ready-for-factory", waitingLabels: ["needs-info", "needs-human"] };
  it("labels: names the missing ones", () => {
    assert.equal(checkLabels(["ready-for-factory", "needs-info", "needs-human"], config).level, "ok");
    assert.match(checkLabels(["ready-for-factory"], config).message, /needs-info, needs-human/);
  });
  it("ignore: needs the line and git agreeing", () => {
    assert.equal(checkIgnore(probe({ ".gitignore": "node_modules/\nfactory/jobs/\n" })).level, "ok");
    assert.equal(checkIgnore(probe({ ".gitignore": "node_modules/\n" })).level, "fail");
    assert.match(checkIgnore(probe({ ".gitignore": "factory/jobs/\n" }, undefined, false)).message, /check-ignore/);
  });
  it("ruleset: every required check must be required", () => {
    const rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "verify" }] } }];
    assert.equal(checkRequiredChecks(rules, ["verify"], "main").level, "ok");
    assert.match(checkRequiredChecks(rules, ["verify", "conventions"], "main").message, /conventions/);
    assert.equal(checkRequiredChecks([], ["verify"], "main").level, "fail");
  });
  it("merge method: the repo must allow it", () => {
    assert.equal(checkMergeMethod({ allow_squash_merge: true }, "squash").level, "ok");
    assert.equal(checkMergeMethod({ allow_squash_merge: false, allow_merge_commit: true }, "squash").level, "fail");
    assert.equal(checkMergeMethod({ allow_rebase_merge: true }, "rebase").level, "ok");
  });
});

describe("addenda", () => {
  const file = "factory/addenda/approver.addendum.md";
  const at = (text: string | null, addenda?: Record<string, string>) => checkAddenda(probe({
    "factory.lock.json": lock({ agents: { "README.md": sha("r"), "approver.agent.md": sha("a") }, ...(addenda ? { addenda } : {}) }), ...(text === null ? {} : { [file]: text }),
  }));
  it("is ok when they match the lock (CRLF read as LF), and when there are none, also in an older lock", () => {
    assert.equal(at("x\r\ny\r\n", { "approver.addendum.md": sha("x\ny\n") }).level, "ok");
    assert.equal(at(null, {}).level, "ok");
    assert.equal(at(null).level, "ok");
  });
  it("fails on one edited, deleted or added without a pin, and says how to pin it", () => {
    for (const [f, why] of [
      [at("edited", { "approver.addendum.md": sha("x") }), /approver\.addendum\.md: changed/],
      [at(null, { "approver.addendum.md": sha("x") }), /approver\.addendum\.md: recorded in the lock but missing/],
      [at("x"), /approver\.addendum\.md: on disk but not in the lock/],
    ] as const) {
      assert.equal(f.level, "fail");
      assert.match(f.message, why);
      assert.match(f.fix ?? "", /agent\.ts pin/);
    }
  });
  it("fails on one no run could use, even when it is pinned", () => {
    const f = checkAddenda(probe({ "factory.lock.json": lock({ agents: { "approver.agent.md": sha("a") }, addenda: { "aprover.addendum.md": sha("x") } }), "factory/addenda/aprover.addendum.md": "x" }));
    assert.equal(f.level, "fail");
    assert.match(f.message, /no agent named "aprover"/);
  });
  it("fails without a lock", () => assert.equal(checkAddenda(probe({})).level, "fail"));
  it("the real probe sees a drifted addendum on disk", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-addenda-"));
    fs.mkdirSync(path.join(dir, "factory/addenda"), { recursive: true });
    fs.writeFileSync(path.join(dir, file), "edited");
    fs.writeFileSync(path.join(dir, "factory.lock.json"), lock({ agents: { "approver.agent.md": sha("a") }, addenda: { "approver.addendum.md": sha("x") } }));
    assert.match(checkAddenda(realProbe(dir)).message, /changed since it was pinned/);
    assert.deepEqual(realProbe(dir).list("factory/none"), []);
  });
});

describe("runDoctor", () => {
  const config = { queueLabel: "q", waitingLabels: ["w"], mergeMethod: "squash" as const };
  it("lists every first-cut check, and reads only through the probe", () => {
    const calls: string[] = [];
    const gh = (p: string) => {
      calls.push(p);
      if (p.endsWith("/labels?per_page=100")) return [{ name: "q" }, { name: "w" }];
      if (p.startsWith("repos/o/r/rules")) return [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "verify" }] } }];
      if (p === "repos/o/r") return { default_branch: "main", allow_squash_merge: true };
      return { ahead_by: 0 };
    };
    const findings = runDoctor(probe({ "factory.lock.json": lock(), ".gitignore": "factory/jobs/\n", ".github/workflows/ci.yml": currentCi }, gh), config, ["verify"]);
    assert.deepEqual(findings.map((f) => f.check), ["lock-behind", "chain-edited", "addenda", "ci-contract", "package-json", "gitignore", "labels", "merge-method", "required-checks"]);
    assert.equal(worst(findings), "fail");
    assert.ok(calls.every((c) => c.startsWith("repos/")));
  });
  it("a gh failure is a warn naming the check, not a crash", () => {
    const findings = runDoctor(probe({}), config, ["verify"]);
    for (const c of ["labels", "merge-method", "required-checks"]) assert.equal(findings.find((f) => f.check === c)?.level, "warn");
  });
  it("formats the fix under a failing line", () => {
    assert.match(formatFindings([{ check: "x", level: "fail", message: "m", fix: "do y" }]), /FAIL x: m\n\s+fix: do y/);
  });
});

describe("setup is repeatable", () => {
  it("ensureGitignore appends once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-"));
    fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/");
    assert.deepEqual(ensureGitignore(dir), ["factory/jobs/"]);
    const once = fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
    assert.equal(once, "node_modules/\nfactory/jobs/\n");
    assert.deepEqual(ensureGitignore(dir), []);
    assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), once);
  });
  it("ensureLabels creates only what is missing", () => {
    const made: string[] = [];
    assert.deepEqual(ensureLabels(["a"], ["a", "b", "b"], (n) => made.push(n)), ["b"]);
    assert.deepEqual(made, ["b"]);
    assert.deepEqual(ensureLabels(["a", "b"], ["a", "b"], (n) => made.push(n)), []);
    assert.deepEqual(made, ["b"]);
  });
});

describe("setupTarget (what install runs after the copy)", () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "doctor-setup-"));
  const fakeGithub = (have: string[]) => {
    const created: string[] = [];
    return { created, github: { labels: () => [...have, ...created], create: (n: string) => { created.push(n); } } };
  };
  it("a second run is a no-op for labels and .gitignore", () => {
    const dir = tmp();
    const g = fakeGithub(["a"]);
    const first = setupTarget(dir, ["a", "b", "c"], g.github);
    assert.deepEqual(first, { gitignoreAdded: ["factory/jobs/"], labelsCreated: ["b", "c"] });
    const second = setupTarget(dir, ["a", "b", "c"], g.github);
    assert.deepEqual(second, { gitignoreAdded: [], labelsCreated: [] });
    assert.deepEqual(g.created, ["b", "c"]);
    fs.rmSync(dir, { recursive: true });
  });
  it("a GitHub failure or no origin is reported, never thrown, and .gitignore is still set up", () => {
    const dir = tmp();
    const down = { labels: () => { throw new Error("gh: HTTP 401\nmore"); }, create: () => {} };
    assert.deepEqual(setupTarget(dir, ["a"], down), { gitignoreAdded: ["factory/jobs/"], labelsCreated: null, labelsError: "gh: HTTP 401" });
    assert.deepEqual(setupTarget(dir, ["a"], null), { gitignoreAdded: [], labelsCreated: null, labelsError: "no GitHub origin" });
    fs.rmSync(dir, { recursive: true });
  });
});

describe("the exit code (install and doctor)", () => {
  const f = (level: "ok" | "warn" | "fail") => ({ check: "x", level, message: "m" });
  it("a fail is 1; a warn or all ok is 0", () => {
    assert.equal(exitCodeOf([f("ok"), f("fail"), f("warn")]), 1);
    assert.equal(exitCodeOf([f("ok"), f("warn")]), 0);
    assert.equal(exitCodeOf([]), 0);
  });
});

describe("the doctor writes nothing", () => {
  const snapshot = (dir: string): string[] =>
    fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort()
      .map((f) => `${f}:${fs.readFileSync(f, "utf8")}`);
  it("the real probe over a real directory leaves every file as it was", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-ro-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    fs.mkdirSync(path.join(dir, "factory"));
    fs.copyFileSync(path.join(import.meta.dirname, "../config.json"), path.join(dir, "factory/config.json"));
    fs.writeFileSync(path.join(dir, "package.json"), "{}");
    const before = snapshot(dir);
    const findings = diagnose(dir);
    assert.ok(findings.length >= 8, "every check ran");
    assert.deepEqual(snapshot(dir), before);
    fs.rmSync(dir, { recursive: true });
  });
});
