// The evidence behind the `implement` tick, through the real CLIs: a repo with a linked worktree,
// `npm run` steps that really run, and `gh` answered by a preload so nothing reaches the network.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { fakeGh } from "../fake-gh.mjs";
import { afterEach, beforeEach, describe, expect, it } from "../test-kit.mjs";
import { recordGate } from "./record.mjs";

const CHAIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENGINE = path.join(CHAIN, "worktree.mjs");
const VERIFY = path.join(CHAIN, "verify.mjs");

let base;
let repo;
let wt;
let gh;
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const head = () => git(wt, "rev-parse", "HEAD");
function commit(file, text = file) {
  fs.writeFileSync(path.join(wt, file), text);
  git(wt, "add", "-A");
  git(wt, "commit", "-q", "-m", file);
}

const node = (cwd, args) => spawnSync(process.execPath, args, { cwd, encoding: "utf8", env: { ...process.env, npm_execpath: "" } });
const verify = () => node(wt, [VERIFY]);
const engine = (...args) => node(wt, [ENGINE, ...args]);
const cleared = () => engine("cleared").stdout.trim().split("\n");
const implementLine = () => {
  const res = node(repo, [...gh, ENGINE, "rungs", "7"]);
  expect(res.status).toBe(0);
  return res.stdout.split("\n").find((l) => l.startsWith("implement #7"));
};

const answerGh = (pulls) => {
  gh = fakeGh(
    base,
    `if (call.includes("graphql")) return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } });
if (args.includes("--slurp")) return "[[]]";
return ${JSON.stringify(JSON.stringify(pulls))};`,
  );
};
const openPr = (sha = head()) => answerGh([{ number: 9, state: "open", merged_at: null, head: { ref: "feat/7-x", sha } }]);

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "record-cli-"));
  repo = path.join(base, "repo");
  fs.mkdirSync(repo);
  answerGh([]);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, review: "local", verify: { steps: ["step"] } }));
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "t", version: "1.0.0", scripts: { step: "node step.cjs" } }));
  fs.writeFileSync(path.join(repo, "step.cjs"), "");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  wt = path.join(base, "worktrees", "feat-7-x");
  git(repo, "worktree", "add", "-q", "-b", "feat/7-x", wt);
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe("the implement rung follows the record for the head", () => {
  it("names verify as the worktree's own package manager runs it", () => {
    commit("pnpm-lock.yaml");
    expect(implementLine()).toContain("(not recorded for the head: pnpm run verify; /code-review");
    commit("yarn.lock");
    expect(implementLine()).toContain("the verify script, which cannot run yet: cannot tell which package manager this repo uses");
  });

  it("un-ticked with commits and no record, ticked with one, un-ticked by the next commit", () => {
    commit("a.txt");
    expect(implementLine()).toContain("(not recorded for the head: npm run verify; /code-review");

    expect(verify().status).toBe(0);
    expect(engine("reviewed", head()).status).toBe(0);
    expect(implementLine()).toMatch(/ {2}✔$/);

    commit("b.txt");
    expect(implementLine()).toContain("(not recorded for the head: npm run verify; /code-review");
  });

  it("uncommitted changes un-tick it: make-pr would commit them unreviewed", () => {
    commit("a.txt");
    recordGate(wt, "verify", head());
    recordGate(wt, "review", head());
    fs.writeFileSync(path.join(wt, "pending.txt"), "");
    expect(implementLine()).toContain("(uncommitted changes:");
  });

  describe("a PR head that is not the recorded one", () => {
    const recordHead = () => {
      commit("a.txt");
      recordGate(wt, "verify", head());
      recordGate(wt, "review", head());
    };

    it("un-ticks when the PR has a commit the worktree lacks, fetched or not", () => {
      recordHead();
      const recorded = head();
      commit("pushed-from-elsewhere.txt");
      const pushed = head();
      git(wt, "reset", "-q", "--hard", recorded);
      for (const sha of [pushed, "f".repeat(40)]) {
        openPr(sha);
        expect(implementLine()).toContain(`(the PR head ${sha.slice(0, 7)} is not in the worktree: pull it`);
      }
    });

    it("keeps the tick while recorded commits wait to be pushed", () => {
      const pushed = head();
      recordHead();
      openPr(pushed);
      expect(implementLine()).toMatch(/ {2}✔$/);
    });
  });

  describe("a merge of the base into a recorded branch", () => {
    const record = () => {
      recordGate(wt, "verify", head());
      recordGate(wt, "review", head());
    };
    const baseMoves = (file) => {
      fs.writeFileSync(path.join(repo, file), "");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "main moves");
      git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
      git(wt, "merge", "-q", "--no-ff", "-m", "Merge main", "main");
    };
    const mergeBase = () => {
      commit("a.txt");
      record();
      baseMoves("main.txt");
    };

    it("counts a record made on the merge itself, and on one under a later merge", () => {
      mergeBase();
      record();
      openPr();
      expect(implementLine()).toMatch(/ {2}✔$/);
      baseMoves("main-again.txt");
      expect(implementLine()).toMatch(/ {2}✔$/);
    });

    it("keeps the tick with a PR open: finish makes that merge itself, and GitHub verifies it", () => {
      mergeBase();
      openPr();
      expect(implementLine()).toMatch(/ {2}✔$/);
    });

    it("does not when the merge carries an edit of its own", () => {
      mergeBase();
      fs.writeFileSync(path.join(wt, "slipped-in.txt"), "");
      git(wt, "add", "-A");
      git(wt, "commit", "-q", "--amend", "--no-edit");
      openPr();
      expect(implementLine()).toContain("(not recorded for the head:");
    });

    it("does not before there is a PR: nothing has verified the combination", () => {
      mergeBase();
      expect(implementLine()).toContain("(not recorded for the head:");
    });

    it("a merge of unrelated history is unreviewed work, and a record on it still counts", () => {
      commit("a.txt");
      record();
      const orphan = git(wt, "commit-tree", "-m", "orphan", git(wt, "rev-parse", "HEAD^{tree}"));
      git(wt, "merge", "-q", "--no-ff", "--allow-unrelated-histories", "-m", "Merge orphan", orphan);
      openPr();
      expect(implementLine()).toContain("(not recorded for the head:");
      record();
      expect(implementLine()).toMatch(/ {2}✔$/);
    });

    it("a merge of any other branch is unreviewed work", () => {
      mergeBase();
      git(repo, "update-ref", "refs/remotes/origin/main", "HEAD~1");
      openPr();
      expect(implementLine()).toContain("(not recorded for the head:");
    });
  });
});

describe("worktree.mjs cleared", () => {
  it("names each gate, and exits 0 only with both", () => {
    commit("a.txt");
    expect(cleared()).toEqual(["verify: missing", "review: missing"]);
    recordGate(wt, "verify", head());
    expect(cleared()).toEqual(["verify: recorded", "review: missing"]);
    expect(engine("cleared").status).toBe(1);
    recordGate(wt, "review", head());
    expect(cleared()).toEqual(["verify: recorded", "review: recorded"]);
    expect(engine("cleared").status).toBe(0);
  });

  it("says when the review was a verified re-install, which make-pr has to report", () => {
    recordGate(wt, "review", head(), "reinstall");
    expect(cleared()).toEqual(["verify: missing", "review: recorded (verified template re-install)"]);
  });

  it("a record never dirties the tree", () => {
    recordGate(wt, "review", head());
    expect(git(wt, "status", "--porcelain")).toBe("");
  });

  it("uncommitted changes are not covered by the record", () => {
    recordGate(wt, "verify", head());
    recordGate(wt, "review", head());
    fs.writeFileSync(path.join(wt, "pending.txt"), "");
    const res = engine("cleared");
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/uncommitted changes/);
  });

  it("an unreadable record is no record, and the next gate replaces it", () => {
    recordGate(wt, "verify", head());
    const file = path.resolve(wt, git(wt, "rev-parse", "--git-path", "chain-gates.json"));
    for (const text of ["{", "null", "[]", '{"verify":null}']) {
      fs.writeFileSync(file, text);
      expect(cleared()).toEqual(["verify: missing", "review: missing"]);
    }
    recordGate(wt, "verify", head());
    expect(cleared()[0]).toBe("verify: recorded");
  });
});

describe("worktree.mjs reviewed", () => {
  it("refuses a sha that is not the head, so a review of an older commit cannot clear it", () => {
    const old = head();
    commit("a.txt");
    const res = engine("reviewed", old);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/is not HEAD/);
    expect(cleared()[1]).toBe("review: missing");
  });

  it("refuses uncommitted changes", () => {
    fs.writeFileSync(path.join(wt, "pending.txt"), "");
    const res = engine("reviewed", head());
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/uncommitted changes/);
  });

  it.each(["", "HEAD", "abc1234"])("needs the full sha, not '%s'", (arg) => {
    expect(engine("reviewed", arg).status).toBe(2);
  });
});
