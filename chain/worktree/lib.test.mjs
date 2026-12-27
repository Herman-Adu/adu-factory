import path from "node:path";
import { describe, expect, it } from "../test-kit.mjs";

import {
  branchFromIssue, failure, isInside, isValidBranch, nestingProblem, parseWorktrees, slugOf, worktreeDir,
} from "./lib.mjs";

describe("failure", () => {
  const cases = [
    { what: "the first line of stderr", e: { stderr: "\nHTTP 502\nmore", message: "Command failed" }, want: "HTTP 502" },
    { what: "the message when stderr is empty", e: { stderr: "", message: "timed out\nmore" }, want: "timed out" },
    { what: "the value itself when it is no error", e: "plain", want: "plain" },
  ];
  it.each(cases)("is $what", ({ e, want }) => expect(failure(e)).toBe(want));
});

describe("branch validation", () => {
  it.each(["fix/16-forge-scene-lint", "feat/38-port-worktree-chain", "chore/1-a"])("accepts %s", (b) =>
    expect(isValidBranch(b)).toBe(true));
  it.each(["main", "fix/forge", "Fix/16-x", "fix/16-", "fix/16-a_b", "wip/16-x", "fix/16-x/y"])("rejects %s", (b) =>
    expect(isValidBranch(b)).toBe(false));
});

describe("paths", () => {
  it("slugs slashes", () => expect(slugOf("fix/16-a")).toBe("fix-16-a"));
  it("puts worktrees beside the repo, not inside", () => {
    const root = path.resolve("/r/adu-dev");
    const dir = worktreeDir(root, "fix/16-a");
    expect(dir).toBe(path.join(path.resolve("/r"), "worktrees", "fix-16-a"));
    expect(isInside(dir, root)).toBe(false);
  });
  it("isInside is true for self and children only", () => {
    const p = path.resolve("/r/w/a");
    expect(isInside(p, p)).toBe(true);
    expect(isInside(path.join(p, "src"), p)).toBe(true);
    expect(isInside(path.resolve("/r/w/ab"), p)).toBe(false);
    expect(isInside(path.resolve("/r/w"), p)).toBe(false);
  });
  it("treats a child named ..cache as inside, but the parent as outside", () => {
    const p = path.resolve("/r/w/a");
    expect(isInside(path.join(p, "..cache"), p)).toBe(true);
    expect(isInside(path.join(p, ".."), p)).toBe(false);
  });
  it("refuses to nest under an existing worktree", () => {
    const wts = [{ path: path.resolve("/r/worktrees/fix-1-a"), branch: "fix/1-a" }];
    expect(nestingProblem(path.resolve("/r/worktrees/fix-1-a/sub"), wts)).toMatch(/falls under/);
    expect(nestingProblem(path.resolve("/r/worktrees/fix-2-b"), wts)).toBeNull();
  });
});

describe("porcelain", () => {
  it("parses paths, branches and locks, tolerating CRLF and detached heads", () => {
    const text = "worktree C:/r/adu-dev\r\nHEAD abc\r\nbranch refs/heads/main\r\n\r\nworktree C:/r/worktrees/x\r\nHEAD def\r\ndetached\r\nlocked\r\n\r\nworktree C:/r/worktrees/y\r\nHEAD fed\r\nbranch refs/heads/fix/1-y\r\nlocked on a stick\r\n";
    expect(parseWorktrees(text)).toEqual([
      { path: "C:/r/adu-dev", branch: "main", locked: null },
      { path: "C:/r/worktrees/x", branch: null, locked: "" },
      { path: "C:/r/worktrees/y", branch: "fix/1-y", locked: "on a stick" },
    ]);
  });
});

describe("branchFromIssue", () => {
  it("uses the conventional prefix in the title", () =>
    expect(branchFromIssue({ number: 35, title: "test: cover the CONTENT_SOURCE switch in work/lib/index.ts" }))
      .toBe("test/35-cover-the-content-source-switch"));
  it("maps the bug label to fix", () =>
    expect(branchFromIssue({ number: 9, title: "Header overlaps on mobile", labels: [{ name: "bug" }] }))
      .toBe("fix/9-header-overlaps-on-mobile"));
  it("defaults to feat, caps at five words, ASCII only", () => {
    const b = branchFromIssue({ number: 1, title: "Añadir una página de contacto muy larga ahora" });
    expect(b).toMatch(/^feat\/1-/);
    expect(isValidBranch(b)).toBe(true);
    expect(b.split("-").length).toBeLessThanOrEqual(6);
  });
  it("always yields a valid branch", () =>
    expect(isValidBranch(branchFromIssue({ number: 7, title: "!!!" }))).toBe(true));
});
