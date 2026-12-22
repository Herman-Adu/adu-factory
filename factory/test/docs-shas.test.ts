// A commit sha cited in docs/ must be on main: PRs are squash-merged, so a branch sha is gone once
// its branch is. Another repo's commit is written the way GitHub links it, `repo@sha`, and is not
// checked here. Needs full history, so CI checks out with fetch-depth: 0.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "../..");

/** Hex words of sha length. An unquoted one needs a digit and a letter, or it is a word or a number. */
function citedShas(text: string): string[] {
  const hits = text.matchAll(/(?<![\w-])(?<![\w.-]@)(`?)([0-9a-f]{7,40})(?![\w-])/g);
  return [...hits].filter(([, quoted, sha]) => quoted || (/[0-9]/.test(sha!) && /[a-f]/.test(sha!))).map(([, , sha]) => sha!);
}

const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

function onMain(sha: string, main: string): boolean {
  try {
    git("merge-base", "--is-ancestor", sha, main);
    return true;
  } catch {
    return false; // not an ancestor, or no such commit: both are a citation nobody can follow
  }
}

describe("commit shas cited in docs/", () => {
  it("are found in prose and in backticks, but not as another repo's, a number or a word", () => {
    const text = "at `50cc755`, merge b9bfa26 and `1234567`; factory-fixture@442b3c6, o/r@f5859fa, run 30640123, defaced, id fba65787-6417";
    assert.deepEqual(citedShas(text), ["50cc755", "b9bfa26", "1234567"]);
  });

  it("are all on main", () => {
    assert.equal(git("rev-parse", "--is-shallow-repository"), "false", "a shallow clone cannot answer: check out with full history");
    const main = git("for-each-ref", "--count=1", "--format=%(refname)", "refs/remotes/origin/main") || "refs/heads/main";
    const bad = fs
      .readdirSync(path.join(ROOT, "docs"), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".md") || f.endsWith(".mjs"))
      .flatMap((f) => citedShas(fs.readFileSync(path.join(ROOT, "docs", f), "utf8")).filter((sha) => !onMain(sha, main)).map((sha) => `docs/${f.replaceAll("\\", "/")}: ${sha}`));
    assert.deepEqual(bad, [], "cite a commit that is on main (the squash merge, or the PR number); write another repo's as repo@sha");
  });
});
