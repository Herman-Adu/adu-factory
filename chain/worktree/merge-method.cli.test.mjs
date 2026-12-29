// The repo's own command chooses how a PR is merged, through the real CLI: `merge-method`, which the factory asks,
// and the request `finish` sends to GitHub. A real origin, clone and worktree; `gh` is answered by a preload that logs every call.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { fakeGh } from "../fake-gh.mjs";
import { tempDir } from "../test-fixtures.mjs";
import { beforeEach, describe, expect, it } from "../test-kit.mjs";
import { recordGate } from "./record.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");

describe("mergeMethodCommand", { timeout: 120_000 }, () => {
  let base;
  let repo;
  let wt;
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const commit = (cwd, file) => {
    fs.writeFileSync(path.join(cwd, file), file);
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", file);
    git(cwd, "push", "-q", "origin", "HEAD");
  };
  const configure = (over) => fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, review: "local", requiredChecks: ["verify"], verify: { steps: ["test"] }, ...over }));
  /** The command runs `body`, which has the two shas as `head` and `base`. */
  const command = (body) => {
    fs.writeFileSync(path.join(repo, "method.mjs"), `const [head, base] = process.argv.slice(2);\n${body}`);
    configure({ mergeMethodCommand: ["node", "method.mjs"] });
  };

  beforeEach(() => {
    base = fs.realpathSync(tempDir("merge-method-"));
    repo = path.join(base, "repo");
    wt = path.join(base, "worktrees", "feat-7-x");
    git(base, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(base, "clone", "-q", path.join(base, "origin.git"), repo);
    git(repo, "checkout", "-q", "-B", "main");
    commit(repo, "init.txt");
    git(repo, "worktree", "add", "-q", "-b", "feat/7-x", wt);
    commit(wt, "work.txt");
    git(wt, "branch", "-q", "--set-upstream-to=origin/feat/7-x");
  });

  describe("worktree.mjs merge-method", () => {
    const ask = (sha = git(wt, "rev-parse", "HEAD")) => spawnSync(process.execPath, [ENGINE, "merge-method", sha], { cwd: repo, encoding: "utf8" });

    it.each(["merge", "squash"])("prints the command's answer: %s", (method) => {
      command(`console.log(${JSON.stringify(method)});`);
      const res = ask();
      expect([res.status, res.stdout]).toEqual([0, `${method}\n`]);
    });

    it("gives the command the head and the base as it is on GitHub now, and runs it in the main checkout", () => {
      const other = path.join(base, "other");
      git(base, "clone", "-q", path.join(base, "origin.git"), other);
      commit(other, "base-moves.txt");
      command(`import fs from "node:fs"; fs.writeFileSync("asked.json", JSON.stringify([head, base])); console.log("merge");`);
      expect(ask().status).toBe(0);
      expect(JSON.parse(fs.readFileSync(path.join(repo, "asked.json"), "utf8"))).toEqual([git(wt, "rev-parse", "HEAD"), git(other, "rev-parse", "HEAD")]);
    });

    it.each([
      { answer: "another word", body: `console.log("rebase");`, message: /must print merge or squash.*it printed: rebase/ },
      { answer: "more than the word", body: `console.log("> x\\nmerge");`, message: /must print merge or squash.*it printed: > x\nmerge/ },
      { answer: "nothing", body: "", message: /must print merge or squash.*it printed nothing/ },
      { answer: "a failure", body: `console.error("no template remote"); process.exitCode = 4;`, message: /failed \(exit 4\): no template remote/ },
      { answer: "a failure that says why on stdout", body: `console.log("squash\\nno template remote"); process.exitCode = 4;`, message: /failed \(exit 4\).*it printed: squash\nno template remote/ },
    ])("refuses $answer, and shows it", ({ body, message }) => {
      command(body);
      const res = ask();
      expect([res.status, res.stdout]).toEqual([1, ""]);
      expect(res.stderr).toMatch(message);
    });

    it("prints no method in a repo without the setting, and says so", () => {
      configure({});
      const res = ask();
      expect([res.status, res.stdout]).toEqual([0, ""]);
      expect(res.stderr).toContain("mergeMethodCommand");
    });

    it("refuses when the base has the setting and this checkout is too old to have it", () => {
      const other = path.join(base, "other");
      git(base, "clone", "-q", path.join(base, "origin.git"), other);
      fs.writeFileSync(path.join(other, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, mergeMethodCommand: ["node", "method.mjs"], verify: { steps: ["test"] } }));
      commit(other, "setting.txt");
      git(repo, "fetch", "-q", "origin");
      configure({});
      const res = ask();
      expect([res.status, res.stdout]).toEqual([1, ""]);
      expect(res.stderr).toMatch(/origin\/main has a mergeMethodCommand.*git pull/);
    });

    it("refuses anything but a full sha", () => {
      command(`console.log("merge");`);
      expect(ask("main").status).toBe(2);
    });
  });

  describe("worktree.mjs finish", () => {
    /** Land a green, reviewed PR 9 up to the merge request, which GitHub refuses so that nothing after it runs. */
    const finish = () => {
      const sha = git(wt, "rev-parse", "HEAD");
      const log = path.join(base, "gh.log");
      recordGate(wt, "review", sha);
      git(wt, "push", "-q", "-f", "origin", "HEAD:refs/pull/9/head");
      const pull = { number: 9, state: "open", draft: false, title: "feat: x", head: { ref: "feat/7-x", sha }, base: { ref: "main" } };
      const gh = fakeGh(base, `process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(log)}, call + "\\n");
if (call.includes("/pulls/9/merge")) throw new Error("the test stops here");
if (args.includes("graphql")) return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } });
if (call.includes("/check-runs")) return JSON.stringify([{ check_runs: [{ id: 1, name: "verify", status: "completed", conclusion: "success" }] }]);
if (call.includes("/status")) return '[{"statuses":[]}]';
if (args.includes("--slurp")) return "[[]]";
if (call.includes("/compare/")) return '{"behind_by":0}';
if (call.includes("/branches/main")) return '{"protected":false}';
return JSON.stringify(call.includes("/pulls/9") ? ${JSON.stringify(pull)} : [${JSON.stringify(pull)}]);`);
      const res = spawnSync(process.execPath, [...gh, ENGINE, "finish", "7"], { cwd: repo, encoding: "utf8", timeout: 60_000 });
      return { ...res, merges: fs.readFileSync(log, "utf8").split("\n").filter((c) => c.includes("/pulls/9/merge")) };
    };

    it("asks GitHub for the method the command answered", () => {
      command(`console.log("merge");`);
      const { merges } = finish();
      expect(merges.length).toBe(1);
      expect(merges[0]).toContain("merge_method=merge ");
    });

    it("squashes in a repo without the setting", () => {
      configure({});
      expect(finish().merges[0]).toContain("merge_method=squash ");
    });

    it.each([`console.log("rebase");`, "process.exitCode = 1;"])("asks for no merge when the command gives no answer: %s", (body) => {
      command(body);
      const res = finish();
      expect([res.status, res.merges]).toEqual([3, []]);
      expect(res.stderr).toMatch(/refuse: .*`node method\.mjs [0-9a-f]{40} [0-9a-f]{40}`/);
    });
  });
});
