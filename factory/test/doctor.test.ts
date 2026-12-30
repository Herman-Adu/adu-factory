// The doctor's checks, each on its own with a fake probe: no network, no real repo.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import {
  checkAddenda, checkAdminBypass, checkAppPaths, checkAutoMerge, checkChainEdited, checkCiContract as judgeCi, checkIgnore, checkLabels, checkLockBehind, checkFactoryAllow, checkMergeMethod, checkMergeMethodCommand, checkPackage, checkPackageManager, checkRequiredChecks, checkScripts, jobNamesOnPullRequests, reportedBy, wantedLabels,
  checkSandbox, exitCodeOf, formatFindings, runDoctor, worst, type Probe,
} from "../src/doctor.ts";
import { parseConfig } from "../../scripts/worktree/config.mjs";
import type { PackageManager } from "../../scripts/worktree/package-manager.mjs";
import { npm, pnpm, yarn1, yarn2, yarn4 } from "./package-managers.ts";
import { FACTORY_ALLOW } from "../src/chain-manifest.mjs";
import { ensureGitignore, ensureLabels, setupTarget } from "../src/setup.ts";
import { diagnose, realProbe } from "../src/doctor-run.ts";

const sha = (t: string) => crypto.createHash("sha256").update(t).digest("hex");
const fixture = (n: string) => fs.readFileSync(path.join(import.meta.dirname, "fixtures", n), "utf8");
const currentCi = fs.readFileSync(path.join(import.meta.dirname, "../../.github/workflows/ci.yml"), "utf8");

function probe(files: Record<string, string>, gh: (p: string) => unknown = () => { throw new Error("no network in this test"); }, ignored = true): Probe {
  const list = (dir: string) => Object.keys(files).filter((f) => path.posix.dirname(f) === dir).map((f) => path.posix.basename(f));
  return { repo: "o/r", read: (rel) => files[rel] ?? null, list, gh, sandbox: () => [], ignored: () => ignored };
}
const lock = (extra: object = {}) => JSON.stringify({ schemaVersion: 1, template: "T/t", sha: "a".repeat(40), installedAt: "x", ...extra });

const checkCiContract = (workflow: string | null, pm: PackageManager | null, required = ["verify", "conventions"]) => judgeCi(workflow, pm, required);
const chainConfig = (over: object = {}) => JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] }, ...over });

describe("app paths", () => {
  const devServer = { command: ["x"], port: 3000 };
  const judge = (over: object) => {
    const folders: Record<string, string[]> = { ".": ["apps", "docker"], apps: ["web"], "apps/web": ["page.tsx"], docker: ["web.Dockerfile"] };
    return checkAppPaths({ ...probe({}), list: (rel) => folders[rel] ?? [] }, parseConfig(JSON.parse(chainConfig(over))));
  };
  it("says nothing in a repo that starts nothing", () => assert.deepEqual(judge({}), []));
  it("warns while no file can be told from the app", () => {
    assert.deepEqual(judge({ devServer }).map((f) => [f.level, /every file counts/.test(f.message)]), [["warn", true]]);
  });
  it("warns about a folder without a star, which matches the folder and nothing in it", () => {
    const [f] = judge({ devServer, appPaths: ["apps", "docker"] });
    assert.equal(f?.level, "warn");
    assert.match(f?.message ?? "", /match no file in it: apps, docker$/);
    assert.match(f?.fix ?? "", /apps\/\*\*/);
  });
  it("warns about a folder in another case, which Windows would find and git never prints", () => {
    const [f] = checkAppPaths({ ...probe({}), list: (rel) => ({ ".": ["apps"], apps: ["web"], Apps: ["web"] })[rel] ?? [] }, parseConfig(JSON.parse(chainConfig({ devServer, appPaths: ["Apps/web/**", "Apps"] }))));
    assert.match(f?.message ?? "", /no such file or folder: Apps\/web\/\*\*, Apps$/);
    assert.doesNotMatch(f?.fix ?? "", /write/, "Apps/** would match nothing either");
  });
  it("warns about an environment that no change is known to need", () => {
    const [f] = judge({ devServer, appPaths: ["apps/**"], environment: { start: ["a"], stop: ["b"], status: ["c"] } });
    assert.equal(f?.level, "warn");
    assert.match(f?.message ?? "", /^`environment\.paths` is not set.*page review/);
  });
  it("tells a repo with only an environment what is missing there, and nothing about dev servers it does not have", () => {
    const [f] = judge({ appPaths: ["apps/**"], environment: { start: ["a"], stop: ["b"], status: ["c"] } });
    assert.match(f?.message ?? "", /^`environment\.paths` is not set, so no change is known to be one to how it is built$/);
  });
  it("names a pattern that goes on past a file, where a real listing throws", () => {
    const list = (rel: string) => { if (rel === "docker/web.Dockerfile") throw Object.assign(new Error("not a directory"), { code: "ENOTDIR" }); return ({ ".": ["docker"], docker: ["web.Dockerfile"] })[rel] ?? []; };
    const [f] = checkAppPaths({ ...probe({}), list }, parseConfig(JSON.parse(chainConfig({ devServer, appPaths: ["docker/web.Dockerfile/x"] }))));
    assert.match(f?.message ?? "", /no such file or folder: docker\/web\.Dockerfile\/x/);
  });
  it("names a file that is written as a folder: nothing is in it", () => {
    const [f] = judge({ devServer, appPaths: ["apps/web/page.tsx/**", "apps/web/page.tsx", "apps/web/*.tsx"] });
    assert.match(f?.message ?? "", /no such file or folder: apps\/web\/page\.tsx\/\*\*$/);
  });
  it("says a folder could not be read, does not call it absent, and still says the rest", () => {
    const list = () => { throw Object.assign(new Error("EACCES: permission denied, apps"), { code: "EACCES" }); };
    const [f] = checkAppPaths({ ...probe({}), list }, parseConfig(JSON.parse(chainConfig({ environment: { start: ["a"], stop: ["b"], status: ["c"], paths: ["apps/**"] } }))));
    assert.equal(f?.level, "warn");
    assert.match(f?.message ?? "", /^`appPaths` is not set.*; could not check apps\/\*\*: EACCES/);
    assert.match(f?.fix ?? "", /^set them in worktree\.config\.json.*; make the folder that was not read readable, then re-run the doctor$/);
    const [only] = checkAppPaths({ ...probe({}), list }, parseConfig(JSON.parse(chainConfig({ devServer, appPaths: ["apps/**"] }))));
    assert.match(only?.fix ?? "", /^make the folder/, "the config is right, so nobody is sent to change it");
    assert.doesNotMatch(f?.message ?? "", /no such file/);
  });
  it("accepts patterns whose folder is there, and warns about one whose folder is not: it would match nothing", () => {
    const environment = { start: ["a"], stop: ["b"], status: ["c"], paths: ["docker/**"] };
    assert.deepEqual(judge({ devServer, environment, appPaths: ["apps/web/**", "**/*.css", "apps/*/page.tsx"] }).map((f) => f.level), ["ok"]);
    const [f] = judge({ devServer, environment: { ...environment, paths: ["dokcer/**"] }, appPaths: ["apps/web/**", "apps/wbe/**"] });
    assert.equal(f?.level, "warn");
    assert.match(f?.message ?? "", /apps\/wbe\/\*\*, dokcer\/\*\*/);
    assert.doesNotMatch(f?.message ?? "", /apps\/web/);
  });
});

describe("ci contract", () => {
  it("fails the ci.yml as it was at 197e870 and says why", () => {
    const f = checkCiContract(fixture("ci-197e870.yml"), npm);
    assert.equal(f.level, "fail");
    assert.match(f.message, /concurrency group has no draft state/);
    assert.doesNotMatch(f.message, /; /, "only the one problem is reported");
  });
  it("passes the current ci.yml", () => assert.equal(checkCiContract(currentCi, npm).level, "ok"));
  it("is not satisfied by the words in comments", () => {
    const f = checkCiContract("# ready_for_review, npm ci, npm run verify, pull_request.draft\non:\n  pull_request:\n    types: [opened]\njobs:\n  verify:\n    steps: []\n", npm);
    assert.equal(f.level, "fail");
    assert.match(f.message, /ready_for_review/);
    assert.match(f.message, /does not run `npm ci` then `npm run verify`/);
  });
  it("does not borrow another job's `if` or a group from outside `concurrency`", () => {
    const wf = "on:\n  pull_request:\n    types: [ready_for_review]\njobs:\n  verify:\n    runs-on: x\n    steps:\n      - run: npm ci\n      - run: npm run verify\n  other:\n    if: github.event.pull_request.draft\n    runs-on: x\n";
    const f = checkCiContract(wf, npm);
    assert.match(f.message, /does not skip drafts/);
  });
  it("fails a missing file, and a workflow with no verify job or no ready_for_review", () => {
    assert.equal(checkCiContract(null, npm).level, "fail");
    const f = checkCiContract("on:\n  pull_request:\n    types: [opened]\njobs:\n  build:\n    steps: []\n", npm);
    assert.match(f.message, /no job named `verify`/);
    assert.match(f.message, /ready_for_review/);
  });

  it("finds the job by the names in the config: its id, its `name`, a matrix or a called workflow", () => {
    const job = (head: string) => currentCi.replace(/^ {2}verify:$/m, head);
    for (const [head, name] of [["  build:", "build"], ["  build:\n    name: Verify", "Verify"], ['  build:\n    name: "Build and test"', "Build and test"], ["  build:", "build (24)"], ["  build:", "build / unit"], ["  build:\n    name: Build (${{ matrix.app }})", "Build (web)"], ["  build:\n    name: Build ${{ matrix.app }} [x]", "Build web [x]"], ["  build:\n    name: Test${{ matrix.exp && ' (exp)' || '' }}", "Test"]] as const) {
      assert.equal(checkCiContract(job(head), npm, [name]).level, "ok", `${head} as ${name}`);
    }
    assert.match(checkCiContract(job("  build:\n    name: Verify"), npm, ["build"]).message, /^no job named `build`$/);
    assert.match(checkCiContract(job("  build:\n    name: Build ${{ matrix.app }}"), npm, ["Test web"]).message, /^no job named `Test web`$/);
    assert.match(checkCiContract(currentCi, npm, ["Verify"]).message, /^no job named `Verify`$/);
  });
  it("looks for no job when the config names no check", () => assert.equal(checkCiContract(currentCi, npm, []).level, "ok"));

  /** The current workflow with these lines where it installs and verifies. */
  const ci = (...steps: string[]) =>
    currentCi.replace(/^ +- run: npm ci$/m, "").replace("cache: npm", "cache: yarn").replace(/^ +- run: npm run verify$/m, steps.map((s) => `      ${s}`).join("\n"));
  const passes = [
    ["npm", npm, "- run: npm ci", "- run: npm run verify"],
    ["npm on one line", npm, "- run: npm ci --prefer-offline && npm run verify"],
    ["npm in every form it always took", npm, "- run: (npm ci)", "- run: npm run verify>out.log"],
    ["npm in a flow mapping, and a longer script name", npm, "- {run: npm ci}", "- run: npm run verify:ci"],
    ["pnpm behind flags with values", pnpm, "- run: pnpm -C . --reporter append-only install", "- run: pnpm -w run verify > out.log"],
    ["pnpm behind a wrapper", pnpm, "- run: if [ -f x ]; then pnpm install; fi", "- run: xvfb-run -a pnpm run verify"],
    ["pnpm in a flow mapping, behind a quoted variable", pnpm, "- { name: Install, run: pnpm install }", '- run: NODE_OPTIONS="--a --b" pnpm -r --workspace-concurrency 1 run verify'],
    ["yarn 1 folded over lines", yarn1, "- run: >-", "    yarn install", "    --frozen-lockfile", "- run: yarn verify"],
    ["pnpm in an action's inputs", pnpm, "- uses: cypress-io/github-action@v6", "  with:", "    install-command: pnpm install --frozen-lockfile", "- uses: devcontainers/ci@v0.3", "  with:", "    runCmd: pnpm verify"],
    ["yarn 1 folded, with a key after it", yarn1, "- run: >-", "    yarn", "    --frozen-lockfile", "  env:", "    A: b", "- run: yarn verify"],
    ["yarn 4 in a condition, and a folded retry", yarn4, "- run: if [ -z x ]; then yarn; fi", "- uses: nick-fields/retry@v3", "  with:", "    command: >-", "      yarn run", "      verify"],
    ["pnpm/action-setup beside a step that may change the lockfile", pnpm, "- uses: pnpm/action-setup@v4", "  with:", "    run_install: true", "- run: pnpm -C docs install --no-frozen-lockfile", "- run: pnpm verify"],
    ["pnpm behind --store-dir", pnpm, "- run: pnpm --store-dir .s install", "- run: pnpm verify"],
    ["yarn 1 after a variable that ends in its name", yarn1, "- run: YARN_CACHE_FOLDER=/tmp/yarn yarn install --frozen-lockfile", "- run: yarn verify"],
    ["pnpm after a path that ends in its name, and in a script input", pnpm, "- run: docker run -v ~/.cache/pnpm:/pnpm app pnpm install", "- uses: reactivecircus/android-emulator-runner@v2", "  with:", "    script: pnpm verify"],
    ["yarn 1 behind a flag with a value", yarn1, "- run: yarn --frozen-lockfile --cache-folder .c", "- run: yarn verify"],
    ["yarn 4 behind a variable and Corepack", yarn4, "- run: CI=1 corepack yarn", "- run: (corepack yarn verify)"],
    ["yarn 2 told to be immutable", yarn2, "- run: yarn install --immutable", "- run: yarn verify"],
    ["pnpm", pnpm, "- run: pnpm install --frozen-lockfile", "- run: pnpm run verify"],
    ["pnpm, short forms", pnpm, "- run: pnpm i", '- run: "pnpm verify"'],
    ["pnpm ci in a block", pnpm, "- run: |", "    pnpm ci", "    pnpm --silent run verify"],
    ["pnpm/setup, which installs", pnpm, "- uses: pnpm/setup@fa36a5e", "  with:", "    cache: true", "- run: pnpm verify"],
    ["pnpm/action-setup told to install", pnpm, "- uses: pnpm/action-setup@v4", "  with:", "    run_install: true", "- run: pnpm verify"],
    ["yarn 1", yarn1, "- run: yarn install --frozen-lockfile", "- run: yarn run verify"],
    ["yarn 1, bare", yarn1, "- run: yarn --frozen-lockfile && yarn verify"],
    ["yarn 4", yarn4, "- run: yarn install --immutable", "- run: yarn run verify"],
    ["yarn 4, bare", yarn4, "- run: |", "    corepack enable && yarn", "    yarn verify"],
  ] as const;
  for (const [name, pm, ...steps] of passes) it(`accepts ${name}`, () => assert.deepEqual(checkCiContract(ci(...steps), pm).message, "ci.yml meets the chain's contract"));

  const refused = [
    ["another manager's commands in a pnpm repo", pnpm, /`pnpm install --frozen-lockfile` then `pnpm run verify`/, "- run: npm ci", "- run: npm run verify"],
    ["pnpm's commands in an npm repo", npm, /`npm ci` then `npm run verify`/, "- run: pnpm ci", "- run: pnpm run verify"],
    ["an install that may change the lockfile", pnpm, /does not run/, "- run: pnpm install --no-frozen-lockfile", "- run: pnpm verify"],
    ["a Yarn 1 install that may", yarn1, /`yarn install --frozen-lockfile` then `yarn run verify`/, "- run: yarn install", "- run: yarn verify"],
    ["no install: a step's name and `cache: yarn` are not one", yarn4, /`yarn install --immutable` then `yarn run verify`/, "- name: Set up yarn", "  run: corepack enable", "- run: yarn verify"],
    ["a Yarn 2 install that may: it is not the default there", yarn2, /does not run/, "- run: yarn install", "- run: yarn verify"],
    ["yarn only enabled", yarn4, /does not run/, "- run: corepack enable yarn", "- run: npm install -g yarn", "- run: yarn verify"],
    ["an install that is only printed", pnpm, /does not run/, "- run: git diff --exit-code pnpm-lock.yaml || echo 'run pnpm install'", "- run: pnpm verify"],
    ["a verify that is only printed", pnpm, /does not run/, "- run: pnpm install", '- run: echo "::error::run pnpm verify"'],
    ["yarn's version and its cache path", yarn4, /does not run/, "- run: yarn -v", "- with:", "    path: |", "      ~/.cache/yarn", "- run: yarn verify"],
    ["a global install", pnpm, /does not run/, "- run: pnpm install -g turbo", "- run: pnpm verify"],
    ["an install that only writes the lockfile", pnpm, /does not run/, "- run: pnpm install --lockfile-only", "- run: pnpm verify"],
    ["steps only named so", pnpm, /does not run/, "- name: pnpm install", "  run: make", "- name: pnpm verify", "  run: make"],
    ["an action told to install without the lockfile", pnpm, /does not run/, "- uses: pnpm/action-setup@v4", "  with:", "    run_install: |", "      - args: [--no-frozen-lockfile]", "- run: pnpm verify"],
    ["no verify", pnpm, /does not run/, "- run: pnpm install", "- run: pnpm run verify:fast"],
    ["pnpm's actions when they do not install", pnpm, /does not run/, "- uses: pnpm/setup@v3", "  with:", "    install: false", "- uses: pnpm/action-setup@v4", "  with:", "    run_install: false", "- run: pnpm verify"],
  ] as const;
  for (const [name, pm, why, ...steps] of refused) it(`refuses ${name}`, () => assert.match(checkCiContract(ci(...steps), pm).message, why));

  it("does not judge the commands while the package manager is unknown", () => assert.equal(checkCiContract(ci("- run: make"), null).level, "ok"));
});

describe("package manager", () => {
  const checks = (...commands: string[]) => JSON.stringify({ schemaVersion: 1, checks: commands.map((command, i) => ({ name: `c${i}`, command, timeoutSeconds: 1 })) });
  const check = (files: Record<string, string>) => checkPackageManager(probe(files)).finding;
  it("is ok when the checks use the repo's own, or none", () => {
    assert.equal(check({ "factory/checks.json": checks("npm test", "npx tsc && node x.mjs") }).level, "ok");
    assert.equal(check({ "pnpm-lock.yaml": "", "factory/checks.json": checks("pnpm run test", "make lint") }).level, "ok");
    assert.equal(check({}).level, "ok");
  });
  it("fails a check the builder would be denied, and names it", () => {
    const f = check({ "pnpm-lock.yaml": "", "factory/checks.json": checks("pnpm test", "pnpm build && npm run typecheck", "CI=1 npm.cmd test", "corepack pnpm test") });
    assert.equal(f.level, "fail");
    assert.match(f.message, /uses pnpm, so the builder cannot run: c1 \(pnpm build && npm run typecheck\), c2 \(CI=1 npm\.cmd test\), c3 \(corepack pnpm test\)$/);
  });
  it("fails a checks.json it cannot read, which no job could be gated with", () => {
    assert.match(check({ "factory/checks.json": "{" }).message, /not a valid list of checks/);
  });
  it("warns about another manager's lockfile in an npm repo", () => {
    const f = check({ "package-lock.json": "{}", "yarn.lock": "" });
    assert.equal(f.level, "warn");
    assert.match(f.message, /also has yarn\.lock$/);
  });
  it("fails a repo that does not tell which it uses", () => {
    const f = check({ "pnpm-lock.yaml": "", "yarn.lock": "" });
    assert.equal(f.level, "fail");
    assert.match(f.fix ?? "", /packageManager/);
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
  it("fails on an edit in the factory's own code", () => {
    const f = checkChainEdited(probe({ "factory.lock.json": lock({ factory: { "factory/src/gate.ts": sha("x") } }), "factory/src/gate.ts": "edited" }));
    assert.equal(f.level, "fail");
    assert.match(f.message, /factory\/src\/gate\.ts/);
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
    const f = checkPackage(probe({ "package.json": JSON.stringify({ scripts, dependencies: { zod: "^4" } }), ".nvmrc": "26" }), npm);
    assert.deepEqual(f.map((x) => x.level), ["ok", "ok", "ok"]);
  });
  it("fails each of: a missing script, no zod, no .nvmrc", () => {
    const f = checkPackage(probe({ "package.json": JSON.stringify({ scripts: { verify: "node scripts/verify.mjs" } }) }), npm);
    assert.deepEqual(f.map((x) => x.level), ["fail", "fail", "fail"]);
    assert.match(f[0]!.message, /skills:check/);
    assert.equal(f[1]!.fix, "npm install zod");
  });
  it("says how to add zod with the repo's package manager", () => {
    const fix = (pm: typeof npm) => checkPackage(probe({ "package.json": "{}" }), pm)[1]!.fix;
    assert.deepEqual([pnpm, yarn1, yarn4].map(fix), ["pnpm add zod", "yarn add zod", "yarn add zod"]);
  });
  it("fails without package.json", () => assert.equal(checkPackage(probe({}), npm)[0]!.level, "fail"));
});

describe("labels, ignore, ruleset, merge method", () => {
  const config = { queueLabel: "ready-for-factory", waitingLabels: ["needs-info", "needs-human"] };
  it("labels: names the missing ones", () => {
    assert.equal(checkLabels(["ready-for-factory", "needs-info", "needs-human", "no-diff"], config).level, "ok");
    assert.match(checkLabels(["ready-for-factory"], config).message, /needs-info, needs-human, no-diff/);
    assert.deepEqual(wantedLabels(config), ["ready-for-factory", "needs-info", "needs-human", "no-diff"], "what install creates");
  });
  it("ignore: needs the line and git agreeing", () => {
    assert.equal(checkIgnore(probe({ ".gitignore": "node_modules/\nfactory/jobs/\n" })).level, "ok");
    assert.equal(checkIgnore(probe({ ".gitignore": "node_modules/\n" })).level, "fail");
    assert.match(checkIgnore(probe({ ".gitignore": "factory/jobs/\n" }, undefined, false)).message, /check-ignore/);
  });
  it("required checks: GitHub must require each named one, by a ruleset or classic protection", () => {
    const ruleset = { ruleset: 1, contexts: ["verify"] };
    const classic = { ruleset: null, contexts: ["conventions"] };
    assert.equal(checkRequiredChecks([ruleset], ["verify"], "main").level, "ok");
    assert.equal(checkRequiredChecks([ruleset, classic], ["verify", "conventions"], "main").level, "ok");
    assert.match(checkRequiredChecks([ruleset], ["verify", "conventions"], "main").message, /does not require on main: conventions$/);
    assert.match(checkRequiredChecks([ruleset], ["Verify"], "main").message, /: Verify$/);
    assert.equal(checkRequiredChecks([], ["verify"], "main").level, "fail");
  });
  it("required checks: with none named, what GitHub requires is enough, and nothing at all fails", () => {
    assert.equal(checkRequiredChecks([{ ruleset: null, contexts: ["x"] }], [], "main").level, "ok");
    assert.match(checkRequiredChecks([], [], "main").message, /every merge is refused/);
  });
  it("merge method: the repo must allow it", () => {
    assert.equal(checkMergeMethod({ allow_squash_merge: true }, "squash").level, "ok");
    assert.equal(checkMergeMethod({ allow_squash_merge: false, allow_merge_commit: true }, "squash").level, "fail");
    assert.equal(checkMergeMethod({ allow_rebase_merge: true }, "rebase").level, "ok");
  });
});

describe("merge method command (#211)", () => {
  const both = { allow_merge_commit: true, allow_squash_merge: true };
  it("the repo must allow merge commits, and squash too: the command may answer either", () => {
    assert.equal(checkMergeMethodCommand(both, [], "main").level, "ok");
    const noMerge = checkMergeMethodCommand({ ...both, allow_merge_commit: false }, [], "main");
    assert.equal(noMerge.level, "fail");
    assert.match(noMerge.message, /does not allow merge commits/);
    assert.match(checkMergeMethodCommand({ allow_merge_commit: true }, [], "main").message, /does not allow squash merges/);
  });
  it("a ruleset on the base can forbid what the repo's settings allow", () => {
    const squashOnly = { type: "pull_request", parameters: { allowed_merge_methods: ["squash"] } };
    const ruled = checkMergeMethodCommand(both, [squashOnly], "main");
    assert.equal(ruled.level, "fail");
    assert.match(ruled.message, /a ruleset on main does not allow merge commits/);
    assert.match(checkMergeMethodCommand(both, [{ type: "required_linear_history" }], "main").message, /linear history/);
    assert.equal(checkMergeMethodCommand(both, [{ type: "pull_request", parameters: {} }, { type: "deletion" }], "main").level, "ok", "a rule that names no methods allows all");
  });
  it("the doctor runs it in place of the configured method only when the command is set", () => {
    const gh = (p: string) => (p.includes("/rules/branches/main") ? [{ type: "required_linear_history" }] : p === "repos/o/r" ? both : []);
    const levels = (over: object) => runDoctor(probe({ "worktree.config.json": chainConfig(over) }, gh), { queueLabel: "q", waitingLabels: [], mergeMethod: "squash", autoMerge: false }).filter((f) => f.check === "merge-method").map((f) => f.level);
    assert.deepEqual(levels({}), ["ok"]);
    assert.deepEqual(levels({ mergeMethodCommand: ["node", "x.mjs"] }), ["fail"]);
  });
});

describe("admin bypass", () => {
  const CLASSIC = { ruleset: null, contexts: ["verify"] };
  const RULESET = { ruleset: 3, contexts: ["verify"] };
  const admin = { actor_type: "RepositoryRole", actor_id: 5 };
  /** GitHub's answers: classic protection's `enforce_admins`, and the ruleset's body. */
  const check = (sources: Array<typeof CLASSIC | typeof RULESET>, { enforced = true, ruleset = {} as object, autoMerge = false } = {}) =>
    checkAdminBypass((p) => {
      if (p === "repos/o/r/branches/main/protection") return { enforce_admins: { enabled: enforced } };
      if (p === "repos/o/r/rulesets/3") return { bypass_actors: [], current_user_can_bypass: "never", ...ruleset };
      throw new Error(`unexpected ${p}`);
    }, "o/r", "main", sources, autoMerge);

  it("is ok when admins are held to the rules", () => {
    assert.equal(check([CLASSIC]).level, "ok");
    assert.equal(check([RULESET]).level, "ok");
    assert.equal(check([RULESET], { ruleset: { bypass_actors: [{ actor_type: "Integration", actor_id: 9 }] } }).level, "ok");
  });
  const open = [
    ["classic protection that leaves admins out", [CLASSIC], { enforced: false }],
    ["a ruleset the admin role may bypass", [RULESET], { ruleset: { bypass_actors: [admin] } }],
    ["a ruleset organisation admins may bypass", [RULESET], { ruleset: { bypass_actors: [{ actor_type: "OrganizationAdmin", actor_id: null }] } }],
    ["a ruleset the signed-in user may bypass", [RULESET], { ruleset: { bypass_actors: undefined, current_user_can_bypass: "pull_requests_only" } }],
  ] as const;
  for (const [name, sources, answers] of open) it(`warns about ${name}, and fails with autoMerge on`, () => {
    const f = check([...sources], answers);
    assert.equal(f.level, "warn");
    assert.match(f.message, /admins may merge into main past: verify$/);
    assert.equal(check([...sources], { ...answers, autoMerge: true }).level, "fail");
  });
  it("is ok when another source that requires the same check holds", () => {
    assert.equal(check([CLASSIC, RULESET], { enforced: false, autoMerge: true }).level, "ok");
  });
  it("does not guess when the ruleset hides who may bypass it", () => {
    assert.throws(() => check([RULESET], { ruleset: { bypass_actors: undefined } }), /does not show who may bypass/);
  });
});

describe("addenda", () => {
  const file = "factory/addenda/approver.addendum.md";
  const RECORD = "factory/addenda/addenda.lock.json";
  const record = (addenda: Record<string, string>) => JSON.stringify({ schemaVersion: 1, addenda });
  const templateLock = (extra: object = {}) => lock({ agents: { "README.md": sha("r"), "approver.agent.md": sha("a") }, ...extra });
  const at = (text: string | null, addenda?: Record<string, string>) => checkAddenda(probe({
    "factory.lock.json": templateLock(), ...(addenda ? { [RECORD]: record(addenda) } : {}), ...(text === null ? {} : { [file]: text }),
  }));
  it("is ok when they match the project's record (CRLF read as LF), and when there are none, with or without a record", () => {
    assert.equal(at("x\r\ny\r\n", { "approver.addendum.md": sha("x\ny\n") }).level, "ok");
    assert.equal(at(null, {}).level, "ok");
    assert.equal(at(null).level, "ok");
  });
  it("fails on one edited, deleted or added without a pin, and says how to pin it", () => {
    for (const [f, why] of [
      [at("edited", { "approver.addendum.md": sha("x") }), /approver\.addendum\.md: changed/],
      [at(null, { "approver.addendum.md": sha("x") }), /approver\.addendum\.md: recorded in factory\/addenda\/addenda\.lock\.json but missing/],
      [at("x"), /approver\.addendum\.md: on disk but not in factory/],
      [checkAddenda(probe({ "factory.lock.json": templateLock(), [RECORD]: "<<<<<<< HEAD", [file]: "x" })), /addenda\.lock\.json: cannot be read/],
    ] as const) {
      assert.equal(f.level, "fail");
      assert.match(f.message, why);
      assert.match(f.fix ?? "", /agent\.ts pin/);
    }
  });
  it("does not read hashes from the lock: the template's own addendum is nothing its client has to have", () => {
    const shipped = templateLock({ addenda: { "approver.addendum.md": sha("the template's") } });
    assert.equal(checkAddenda(probe({ "factory.lock.json": shipped })).level, "ok");
    assert.equal(checkAddenda(probe({ "factory.lock.json": shipped, [file]: "the template's" })).level, "fail");
  });
  it("fails on one no run could use, even when it is pinned", () => {
    const f = checkAddenda(probe({ "factory.lock.json": templateLock(), [RECORD]: record({ "aprover.addendum.md": sha("x") }), "factory/addenda/aprover.addendum.md": "x" }));
    assert.equal(f.level, "fail");
    assert.match(f.message, /no agent named "aprover"/);
  });
  it("fails without a lock", () => assert.equal(checkAddenda(probe({})).level, "fail"));
  it("the real probe sees a drifted addendum on disk", () => {
    const dir = tempDir("doctor-addenda-");
    fs.mkdirSync(path.join(dir, "factory/addenda"), { recursive: true });
    fs.writeFileSync(path.join(dir, file), "edited");
    fs.writeFileSync(path.join(dir, "factory.lock.json"), templateLock());
    fs.writeFileSync(path.join(dir, RECORD), record({ "approver.addendum.md": sha("x") }));
    assert.match(checkAddenda(realProbe(dir)).message, /changed since it was pinned/);
    assert.deepEqual(realProbe(dir).list("factory/none"), []);
  });
});

describe("the scripts the checks name", () => {
  const scripts = { typecheck: "tsc", test: "node --test" };
  const at = (commands: string[], pm = npm, files: Record<string, string> = {}, steps: string[] = []) => checkScripts(probe({
    "package.json": JSON.stringify({ scripts }), ...files,
    "factory/checks.json": JSON.stringify({ schemaVersion: 1, checks: commands.map((command) => ({ name: "c", command, timeoutSeconds: 1 })) }),
  }), pm, steps)[0]!;
  it("fails naming a verify step and a check whose script is missing", () => {
    const f = at(["npm run typecheck", "npm run lint"], npm, {}, ["test", "e2e"]);
    assert.equal(f.level, "fail");
    assert.match(f.message, /`e2e` in worktree\.config\.json verify\.steps, `lint` in factory\/checks\.json \(c: npm run lint\)/);
    assert.doesNotMatch(f.message, /`test`|`typecheck`/);
  });
  it("finds one behind flags, a variable and another command, and in `test` without `run`", () => {
    for (const c of ["CI=1 npm run --silent lint", "npm test && npm run lint -- --fix", '"npm" run-script lint']) assert.match(at([c]).message, /`lint`/, c);
    const none = checkScripts(probe({ "package.json": "{}", "factory/checks.json": JSON.stringify({ schemaVersion: 1, checks: [{ name: "c", command: "pnpm test", timeoutSeconds: 1 }] }) }), pnpm, []);
    assert.match(none[0]!.message, /`test`/);
  });
  it("is ok when they exist, and does not guess at a command that may run something else", () => {
    for (const c of ["npm run typecheck", "npm test", "npx eslint .", "node x.mjs", "npm run lint -w web", "npm --prefix web run lint", "cd web && npm run lint", "npm run lint --if-present"]) assert.equal(at([c]).level, "ok", c);
    for (const c of ["npm run lint -ws", "npm run lint -w=web", "npm run --loglevel error test", 'bash -c "cd web && npm run lint"']) assert.equal(at([c]).level, "ok", c);
    for (const c of ['pnpm run "/^lint:.*/"', "pnpm audit", "pnpm eslint .", "pnpm --filter web run lint", "pnpm -r run lint"]) assert.equal(at([c], pnpm).level, "ok", c);
    const bin = { "node_modules/.bin/eslint": "" };
    for (const [c, pm] of [["yarn run eslint", yarn1], ["yarn eslint .", yarn1], ["pnpm eslint .", pnpm], ["pnpm audit", pnpm], ["pnpm recursive run lint", pnpm], ["pnpm run --reporter silent test", pnpm], ["pnpm --reporter append-only typecheck", pnpm], ["yarn --mutex network test", yarn1]] as const) assert.equal(at([c], pm, bin).level, "ok", c);
    for (const [c, pm] of [["yarn run lint", yarn1], ["yarn lint", yarn1], ["pnpm lint", pnpm], ["pnpm run eslint", pnpm]] as const) assert.equal(at([c], pm, bin).level, "fail", c);
  });
  it("leaves a missing package.json to its own finding", () => assert.deepEqual(checkScripts(probe({}), npm, ["test"]), []));
});

describe("autoMerge and the check marked as the tests", () => {
  const at = (autoMerge: boolean, checks?: object[]) =>
    checkAutoMerge(probe(checks === undefined ? {} : { "factory/checks.json": JSON.stringify({ schemaVersion: 1, checks }) }), autoMerge);
  const test = { name: "test", command: "npm test", timeoutSeconds: 1 };
  it("fails with autoMerge on and no marked check, saying what to mark and what to do without tests", () => {
    const f = at(true, [test, { ...test, runsTests: false }]);
    assert.equal(f.level, "fail");
    assert.match(f.message, /autoMerge is on, but no check in factory\/checks\.json is marked as the tests/);
    assert.match(f.fix ?? "", /"runsTests": true.*autoMerge.*false/);
    assert.match(at(true).message, /missing or not a valid list/);
  });
  it("is ok with a marked check, and with autoMerge off", () => {
    assert.equal(at(true, [test, { ...test, runsTests: true }]).level, "ok");
    assert.equal(at(false, [test]).level, "ok");
    assert.equal(at(false).level, "ok");
  });
});

describe("the check names the workflows report", () => {
  it("reads each job's name, whatever the indentation", () => {
    const wf = "on: push\njobs:\n    # verify:\n    build:\n        name: Verify\n        steps: []\n    qa:\n        steps: []\n";
    assert.deepEqual(jobNamesOnPullRequests([wf]), ["Verify", "qa"]);
    assert.deepEqual(jobNamesOnPullRequests([currentCi, "jobs:\r\n  conventions:\r\n    runs-on: x\r\n"]), ["verify", "conventions"]);
    assert.ok(reportedBy(["build"], "build (24)") && !reportedBy(["Verify"], "verify"));
  });
  it("counts only workflows a pull request can start", () => {
    const names = (on: string) => jobNamesOnPullRequests([`${on}\n\nenv:\n  X: pull_request\njobs:\n  a:\n    steps: []\n`]).length;
    for (const on of ["on: [push, pull_request]", "on:\n  [workflow_dispatch, pull_request]", "on: [\n  push,\n  pull_request,\n]", "on: [\n  workflow_dispatch,\n  pull_request\n]", "on: {\n  pull_request: {}\n}", "on: { workflow_dispatch: {}, pull_request: { types: [opened] } }", "on:\n  push: { branches: [main, 'feat/**'] }", "on:\n  push:\n    branches: [\n      main,\n      'feat/**',\n    ]", "on:\n  push:\n    branches:\n      [main, 'feat/**']", "on:\n- pull_request", "on:\n  push:\n    branches: [main]\n\n  pull_request:", "on: push", "on:\n  push:\n    branches: [main, 'feat/**']", "on:\n  push:\n    branches:\n      - '**'\n    tags: [v1]", "on:\n  push:\n  workflow_run:\n    branches: [main]", '"on":\n  pull_request_target:']) assert.equal(names(on), 1, on);
    for (const on of ["on:\n  push:\n    branches: [main]", "on:\n  schedule:\n    - cron: x", "on: workflow_dispatch", "on:\n  push: { branches: [main] }", "on: { push: { branches: [main], tags: ['v*'] } }", "on:\n  push: { tags: ['v*'] }", "on:\n  workflow_dispatch:\n    inputs:\n      pull_request:\n        type: string", "on:\n  push:\n    branches: [main]\n    tags: ['v*']", "on:\n  push:\n    tags: ['v*']"]) assert.equal(names(on), 0, on);
  });
});

describe("the factory's allow rules", () => {
  const settings = (allow: unknown) => ({ ".claude/settings.json": JSON.stringify({ permissions: { allow } }) });
  const all = FACTORY_ALLOW;
  it("is ok when every rule is there, among the project's own", () => assert.equal(checkFactoryAllow(probe(settings(["Read(x)", ...all])), true).level, "ok"));
  it("names the missing rule, and only that one", () => {
    const f = checkFactoryAllow(probe(settings(all.filter((r) => !r.includes("gate.ts")))), true);
    assert.equal(f.level, "fail");
    assert.match(f.message, /Bash\(node factory\/bin\/gate\.ts:\*\)/);
    assert.doesNotMatch(f.message, /job\.ts|worktree\.mjs/);
  });
  it("fails when an ask or a deny rule stops the commands all the same, and names it", () => {
    for (const list of ["ask", "deny"]) for (const rule of ["*", "B*", "Bash", "Bash(*)", "Bash(node *)", "Bash(node:*)", "Bash(node factory/bin/job.ts:*)", "Bash(* scripts/worktree.mjs *)", "Bash(node factory/bin/job.ts report:*)", "Bash(node factory/bin/job.ts queue *)", "Bash(node factory/bin/job.ts queue)", "Bash(node factory/bin/job.ts advance * review)", "Bash(run_in_background:true)", "Bash(run_in_background:*)", "Bash( run_in_background : true )"]) {
      const f = checkFactoryAllow(probe({ ".claude/settings.json": JSON.stringify({ permissions: { allow: all, [list]: ["Read(.env)", rule] } }) }), true);
      assert.equal(f.level, "fail", `${list} ${rule}`);
      assert.ok(f.message.includes(`${list}: ${rule}`), f.message);
    }
  });
  it("lets a project keep `merge` for a person while autoMerge is off, and not while it is on", () => {
    const kept = probe({ ".claude/settings.json": JSON.stringify({ permissions: { allow: all, ask: ["Bash(node factory/bin/job.ts merge:*)"] } }) });
    assert.equal(checkFactoryAllow(kept, false).level, "ok");
    assert.equal(checkFactoryAllow(kept, true).level, "fail");
  });
  it("reads the ask and deny rules of settings.local.json too", () => {
    const f = checkFactoryAllow(probe({ ...settings(all), ".claude/settings.local.json": JSON.stringify({ permissions: { ask: ["Bash(node *)"] } }) }), true);
    assert.equal(f.level, "fail");
    assert.match(f.message, /ask: Bash\(node \*\)/);
  });
  it("is ok beside a rule for other commands, or for a subcommand no run needs", () => {
    const deny = ["Read(.env)", "Web*", "mcp__*", "Bash(node other.ts:*)", "Bash(node)", "Bash(rm *)", "Bash(*>*)", "Bash(*<*)", "Bash(* factory/bin/job.ts queue *)", "Bash(node factory/bin/job.ts reopen:*)", "Bash(run_in_background:false)", 3];
    assert.equal(checkFactoryAllow(probe({ ".claude/settings.json": JSON.stringify({ permissions: { allow: all, deny } }) }), true).level, "ok");
  });
  it("names all of them when the settings are absent, unreadable or hold no list", () => {
    for (const files of [{}, { ".claude/settings.json": "{" }, { ".claude/settings.json": "null" }, settings("Read")]) {
      const f = checkFactoryAllow(probe(files as Record<string, string>), true);
      assert.equal(f.level, "fail");
      for (const rule of all) assert.ok(f.message.includes(rule), rule);
    }
  });
});

describe("runDoctor", () => {
  const config = { queueLabel: "q", waitingLabels: ["w"], mergeMethod: "squash" as const, autoMerge: false };
  it("lists every first-cut check, and reads only through the probe", () => {
    const calls: string[] = [];
    const gh = (p: string) => {
      calls.push(p);
      if (p.endsWith("/labels?per_page=100")) return [{ name: "q" }, { name: "w" }, { name: "no-diff" }];
      if (p.startsWith("repos/o/r/rules/branches/release")) return [];
      if (p === "repos/o/r/branches/release") return { protected: true, protection: { required_status_checks: { contexts: ["verify"], checks: [] } } };
      if (p === "repos/o/r/branches/release/protection") return { enforce_admins: { enabled: false } };
      if (p === "repos/o/r") return { default_branch: "main", allow_squash_merge: true };
      return { ahead_by: 0 };
    };
    const findings = runDoctor(probe({ "factory.lock.json": lock(), "worktree.config.json": chainConfig({ base: "release", requiredChecks: ["verify"] }), ".gitignore": "factory/jobs/\n", ".github/workflows/ci.yml": currentCi }, gh), config);
    assert.deepEqual(findings.map((f) => f.check), ["lock-behind", "chain-edited", "addenda", "worktree-config", "package-manager", "ci-contract", "package-json", "auto-merge", "factory-allow", "sandbox", "gitignore", "labels", "merge-method", "required-checks", "admin-bypass"]);
    assert.deepEqual(findings.slice(-2).map((f) => f.level), ["ok", "warn"], "classic protection on the configured base is what is read");
    assert.equal(worst(findings), "fail");
    assert.ok(calls.every((c) => c.startsWith("repos/")));
  });
  it("a gh failure is a warn naming the check, not a crash", () => {
    const findings = runDoctor(probe({ "worktree.config.json": chainConfig() }), config);
    for (const c of ["labels", "merge-method", "required-checks", "admin-bypass"]) assert.equal(findings.find((f) => f.check === c)?.level, "warn");
    const merging = runDoctor(probe({ "worktree.config.json": chainConfig() }), { ...config, autoMerge: true });
    assert.equal(merging.find((f) => f.check === "admin-bypass")?.level, "fail", "with autoMerge on, not knowing is not good enough");
    assert.equal(merging.find((f) => f.check === "auto-merge")?.level, "fail");
  });
  it("a worktree.config.json it cannot use is a fail, and the checks it names are not guessed", () => {
    for (const files of [{}, { "worktree.config.json": "{" }, { "worktree.config.json": chainConfig({ requiredChecks: "verify" }) }]) {
      const findings = runDoctor(probe(files as Record<string, string>), config);
      assert.equal(findings.find((f) => f.check === "worktree-config")?.level, "fail");
      assert.equal(findings.some((f) => f.check === "required-checks"), false);
    }
  });
  it("formats the fix under a failing line", () => {
    assert.match(formatFindings([{ check: "x", level: "fail", message: "m", fix: "do y" }]), /FAIL x: m\n\s+fix: do y/);
  });
});

describe("checkSandbox", () => {
  const sandbox = { template: "t:v1", allowHosts: [], envFiles: [], memory: "4g" };
  it("fails a repo that does not say where its code runs, and warns on a machine that is not ready, with what puts it right", () => {
    assert.equal(checkSandbox(probe({}), undefined).level, "fail");
    assert.equal(checkSandbox(probe({}), sandbox).level, "ok");
    const f = checkSandbox({ ...probe({}), sandbox: () => ["run `sbx settings set browser.enabled false`"] }, sandbox);
    assert.equal(f.level, "warn");
    assert.match(f.message, /browser\.enabled false/);
  });
});

describe("setup is repeatable", () => {
  it("ensureGitignore appends once", () => {
    const dir = tempDir("doctor-");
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
  const tmp = () => tempDir("doctor-setup-");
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
  });
  it("a GitHub failure or no origin is reported, never thrown, and .gitignore is still set up", () => {
    const dir = tmp();
    const down = { labels: () => { throw new Error("gh: HTTP 401\nmore"); }, create: () => {} };
    assert.deepEqual(setupTarget(dir, ["a"], down), { gitignoreAdded: ["factory/jobs/"], labelsCreated: null, labelsError: "gh: HTTP 401" });
    assert.deepEqual(setupTarget(dir, ["a"], null), { gitignoreAdded: [], labelsCreated: null, labelsError: "no GitHub origin" });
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
    const dir = tempDir("doctor-ro-");
    execFileSync("git", ["init", "-q"], { cwd: dir });
    fs.mkdirSync(path.join(dir, "factory"));
    fs.copyFileSync(path.join(import.meta.dirname, "../config.json"), path.join(dir, "factory/config.json"));
    fs.writeFileSync(path.join(dir, "package.json"), "{}");
    const before = snapshot(dir);
    const findings = diagnose(dir);
    assert.ok(findings.length >= 8, "every check ran");
    assert.deepEqual(snapshot(dir), before);
  });
});
