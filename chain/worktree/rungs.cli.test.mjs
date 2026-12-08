// finish-work prints the rung block after teardown, so `worktree.mjs rungs` has to work with the
// worktree gone. A real repo, with `gh` answered by a preload: no network.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "../test-kit.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");

let base;
let repo;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "rungs-cli-"));
  repo = path.join(base, "repo");
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "worktree.config.json"), JSON.stringify({ schemaVersion: 1, verify: { steps: ["test"] } }));
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

const pull = (number, ref, extra) => ({ number, state: "closed", merged_at: null, head: { ref, repo: { full_name: "o/r" } }, base: { repo: { full_name: "o/r" } }, ...extra });

function rungs(issue, pulls) {
  const preload = path.join(base, "fake-gh.mjs");
  fs.writeFileSync(
    preload,
    `import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const real = cp.execFileSync;
cp.execFileSync = (cmd, args, opts) => {
  if (cmd !== "gh") return real(cmd, args, opts);
  const call = args.join(" ");
  if (call.includes("graphql")) return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [{ isResolved: true }] } } } } });
  if (call.includes("/reviews")) return JSON.stringify([[{ state: "COMMENTED" }]]);
  return JSON.stringify([${JSON.stringify(pulls)}]);
};
syncBuiltinESMExports();
`,
  );
  const res = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, ENGINE, "rungs", String(issue)], { cwd: repo, encoding: "utf8" });
  expect(res.status).toBe(0);
  return res.stdout.trimEnd().split("\n");
}

describe("worktree.mjs rungs with the worktree gone", () => {
  it("a merged PR for the issue ticks every rung, at the path the worktree had", () => {
    const out = rungs(7, [pull(9, "feat/7-x", { merged_at: "2026-01-02T00:00:00Z" }), pull(8, "feat/70-other", { merged_at: "2026-01-03T00:00:00Z" })]);
    const wt = path.join(path.dirname(execFileSync(process.execPath, [ENGINE, "root"], { cwd: repo, encoding: "utf8" }).trim()), "worktrees", "feat-7-x");
    expect(out[0]).toBe("Rungs for Issue 7   ← next: none");
    expect(out[3]).toBe(`implement #7 in ${wt}  ✔`);
    expect(out[4]).toBe(`make-pr from ${wt}  ✔  (PR #9)`);
    expect(out[5]).toBe(`resolve-review-suggestions #9 in ${wt}  ✔  (1 resolved)`);
    expect(out[6]).toMatch(/^finish-work #7 .*  ✔$/);
  });

  it("an unregistered worktree still on disk is not torn down", () => {
    fs.mkdirSync(path.join(base, "worktrees", "feat-7-x"), { recursive: true });
    const out = rungs(7, [pull(9, "feat/7-x", { merged_at: "2026-01-02T00:00:00Z" })]);
    expect(out[0]).toBe("Rungs for Issue 7   ← next: finish-work");
    expect(out[6].includes("✔")).toBe(false);
  });

  it("an open PR for the issue means it is not finished, whatever merged before", () => {
    const out = rungs(7, [pull(11, "fix/7-again", { state: "open" }), pull(9, "feat/7-x", { merged_at: "2026-01-02T00:00:00Z" })]);
    expect(out[0]).toBe("Rungs for Issue 7   ← next: start-work");
  });

  it("a fork's branch or an unmerged PR does not finish the issue", () => {
    const fork = pull(12, "feat/7-x", { merged_at: "2026-01-02T00:00:00Z", head: { ref: "feat/7-x", repo: { full_name: "else/r" } } });
    expect(rungs(7, [fork, pull(13, "feat/7-y")])[0]).toBe("Rungs for Issue 7   ← next: start-work");
  });
});
