// Local review mode through the real CLI: `finish` and `gate` read the record in the branch's own
// worktree. A real origin, clone and worktree; `gh` answered by a preload that logs every call.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { fakeGh } from "../fake-gh.mjs";
import { tempDir } from "../test-fixtures.mjs";
import { beforeEach, describe, expect, it } from "../test-kit.mjs";
import { recordGate } from "./record.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");

let base;
let repo;
let wt;
let log;
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const head = () => git(wt, "rev-parse", "HEAD");

function commit(cwd, file) {
  fs.writeFileSync(path.join(cwd, file), file);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", file);
  git(cwd, "push", "-q", "origin", "HEAD");
}

/** Run the engine from the main checkout against PR 9, a draft at `sha`. Marking it ready fails, so `finish` always stops there. */
function engine(args, { sha = head(), admin = true, push = true } = {}) {
  if (push && sha === head()) git(wt, "push", "-q", "-f", "origin", "HEAD:refs/pull/9/head");
  const pr = { number: 9, state: "open", draft: true, title: "feat: x", node_id: "PR_n", merged_at: null, head: { ref: "feat/7-x", sha, repo: null }, base: { ref: "main" } };
  const parents = git(wt, "rev-list", "--parents", "-n", "1", head()).split(" ").slice(1).map((p) => ({ sha: p }));
  const threads = { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } };
  const gh = fakeGh(
    base,
    `process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(log)}, call + "\\n");
const json = JSON.stringify;
if (call.includes("markPullRequestReadyForReview")) throw new Error("the test stops here");
if (call.includes("graphql")) return ${JSON.stringify(JSON.stringify(threads))};
if (args.includes("--slurp")) return "[[]]";
if (args[1] === "user") return json({ login: "owner" });
if (args[1] === "repos/{owner}/{repo}") return json({ permissions: { admin: ${admin} } });
if (call.includes("/compare/")) return json({ behind_by: 0, status: "behind" });
if (call.includes("/commits/")) return json({ parents: ${JSON.stringify(parents)} });
if (call.includes("/issues/")) return json({ number: 7, labels: [], state: "open" });
if (call.includes("/pulls?head=")) return json([${JSON.stringify(pr)}]);
return json(${JSON.stringify(pr)});`,
  );
  fs.writeFileSync(log, "");
  const res = spawnSync(process.execPath, [...gh, ENGINE, ...args], { cwd: repo, encoding: "utf8" });
  return { ...res, calls: fs.readFileSync(log, "utf8") };
}

beforeEach(() => {
  base = tempDir("finish-local-cli-");
  log = path.join(base, "gh.log");
  repo = path.join(base, "repo");
  wt = path.join(base, "worktrees", "feat-7-x");
  const origin = path.join(base, "origin.git");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, repo);
  git(repo, "checkout", "-q", "-B", "main");
  fs.writeFileSync(path.join(repo, "package.json"), "{}");
  fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, review: "local", verify: { steps: ["test"] } }));
  commit(repo, "init.txt");
  git(repo, "worktree", "add", "-q", "-b", "feat/7-x", wt);
  commit(wt, "work.txt");
  git(wt, "branch", "-q", "--set-upstream-to=origin/feat/7-x");
});

const record = () => recordGate(wt, "review", head());
/** What GitHub's update-branch does: the base moves, and a merge of it lands on the branch. */
function updateBranch() {
  commit(repo, "main-moves.txt");
  git(wt, "fetch", "-q", "origin");
  git(wt, "merge", "-q", "--no-ff", "-m", "Merge main", "origin/main");
  git(wt, "push", "-q", "origin", "HEAD");
}

describe("worktree.mjs finish in local mode", () => {
  it("an unrecorded head is refused with the PR untouched, and the command that records it is named", () => {
    const res = engine(["finish", "7"]);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain(`refuse: no review is on record for ${head()}`);
    expect(res.stderr).toContain(`node scripts/worktree.mjs reviewed ${head()}`);
    expect(res.calls).not.toMatch(/markPullRequestReadyForReview|-X (PUT|POST)/);
  });

  it("a commit pushed from elsewhere after the review is refused, though finish pulls it in", () => {
    record();
    const other = path.join(base, "other");
    git(base, "clone", "-q", "-b", "feat/7-x", path.join(base, "origin.git"), other);
    commit(other, "pushed-later.txt");
    const pushed = git(other, "rev-parse", "HEAD");
    const res = engine(["finish", "7"], { sha: pushed });
    expect(res.status).toBe(3);
    expect(res.stderr).toContain(`refuse: no review is on record for ${pushed}`);
  });

  it("a recorded head goes on to be marked ready, and so does a clean merge of the base on top of it", () => {
    record();
    expect(engine(["finish", "7"]).calls).toContain("markPullRequestReadyForReview");
    updateBranch();
    expect(engine(["finish", "7"]).calls).toContain("markPullRequestReadyForReview");
  });

  it("the waiver is for an admin: refused for anyone else before the PR is touched", () => {
    const args = ["finish", "7", "--waive-review", "no reviewer", "--head", head()];
    const refused = engine(args, { admin: false });
    expect(refused.stderr).toContain("only a repository admin can waive the review");
    expect(refused.calls).not.toContain("markPullRequestReadyForReview");
    expect(engine(args).calls).toContain("markPullRequestReadyForReview");
  });
});

describe("worktree.mjs gate in local mode", () => {
  it("refuses an unrecorded head and posts nothing", () => {
    const res = engine(["gate", "9", head()]);
    expect(res.status).toBe(3);
    expect(res.stdout).toMatch(/^refuse: no review is on record/);
    expect(res.calls).not.toContain("-X POST");
  });

  it("passes a recorded head and says so on the PR", () => {
    record();
    const res = engine(["gate", "9", head()]);
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/^ok \(local review\): a local review is on record/);
    expect(res.calls).toContain(`body=Local review for head \`${head()}\``);
  });

  it("passes a clean base merge nobody has pulled yet, and the PR names the commit that was reviewed", () => {
    record();
    const reviewed = head();
    updateBranch();
    const merged = head();
    git(wt, "push", "-q", "-f", "origin", `${merged}:refs/pull/9/head`);
    git(wt, "reset", "-q", "--hard", reviewed);
    const res = engine(["gate", "9", merged], { sha: merged });
    expect(res.stdout).toContain(`${merged} only merges the base; a local review is on record for ${reviewed}`);
    expect(res.calls).toContain(`It only merges the base into \`${reviewed}\``);
  });

  it("refuses a commit pushed from elsewhere that nobody has pulled yet", () => {
    record();
    const other = path.join(base, "other");
    git(base, "clone", "-q", "-b", "feat/7-x", path.join(base, "origin.git"), other);
    commit(other, "pushed-later.txt");
    const pushed = git(other, "rev-parse", "HEAD");
    git(other, "push", "-q", "-f", "origin", "HEAD:refs/pull/9/head");
    expect(engine(["gate", "9", pushed], { sha: pushed }).stdout).toMatch(/^refuse: no review is on record/);
  });

  it("refuses when no worktree here has the branch: the record is in the worktree", () => {
    record();
    git(wt, "checkout", "-q", "--detach");
    expect(engine(["gate", "9", head()]).stdout).toMatch(/^refuse: no review is on record/);
  });

  it("refuses when the worktree's folder was deleted by hand, and a waiver still passes", () => {
    const sha = head();
    record();
    engine(["gate", "9", sha]);
    const answer = (...more) => spawnSync(process.execPath, ["--import", pathToFileURL(path.join(base, "fake-gh.mjs")).href, ENGINE, "gate", "9", sha, ...more], { cwd: repo, encoding: "utf8" });
    fs.rmSync(wt, { recursive: true, force: true });
    expect(answer().stdout).toMatch(/^refuse: no review is on record/);
    expect(answer("--waive-review", "worktree lost").stdout).toMatch(/^ok \(waived by owner\)/);
  });

  it("a fetch that fails is an error that says why, never a pass", () => {
    record();
    git(repo, "remote", "set-url", "origin", path.join(base, "gone.git"));
    const args = ["gate", "9", head()];
    const res = engine(args, { push: false });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/gone\.git/);
    expect(res.stdout).toBe("");
  });

  it("an admin's waiver passes it, and the PR names a waiver and not a review", () => {
    const res = engine(["gate", "9", head(), "--waive-review", "no reviewer"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/^ok \(waived by owner\)/);
    expect(res.calls).toContain("body=Local review waived by @owner");
    expect(res.calls).not.toContain("body=Local review for head");
  });
});
