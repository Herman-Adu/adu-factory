import { describe, expect, it } from "../test-kit.mjs";

import { renderRungs } from "./rungs.mjs";

const WT = "C:\\repo\\worktrees\\feat-84-x";
const base = { issue: 84, worktree: WT, root: "C:\\repo\\adu-dev", commitsAhead: 0, pr: null, threads: null, reviewed: true, verifiedSha: null, head: "abc1234def" };
const lines = (s) => renderRungs(s).split("\n");
const next = (s) => /← next: (\S+)/.exec(lines(s)[0])[1];

describe("renderRungs", () => {
  it("fresh worktree: start-work ticked, implement next", () => {
    const out = lines(base);
    expect(out[0]).toBe("Rungs for Issue 84   ← next: implement");
    expect(out[2]).toBe("start-work #84  ✔");
    expect(out[3]).toBe(`implement #84 in ${WT}`);
  });

  it("commits ahead tick implement; pre-PR keeps the placeholder", () => {
    const out = lines({ ...base, commitsAhead: 2 });
    expect(out[3]).toBe(`implement #84 in ${WT}  ✔`);
    expect(out[4]).toBe(`make-pr from ${WT}  (#<PR n> = PR number, known after make-pr)`);
    expect(out[5]).toBe(`resolve-review-suggestions #<PR n> in ${WT}`);
    expect(next({ ...base, commitsAhead: 2 })).toBe("make-pr");
  });

  it("a PR ticks make-pr and fills the number", () => {
    const s = { ...base, commitsAhead: 1, pr: 90, threads: { open: 0, resolved: 0 } };
    const out = lines(s);
    expect(out[4]).toBe(`make-pr from ${WT}  ✔  (PR #90)`);
    expect(out[5]).toBe(`resolve-review-suggestions #90 in ${WT}  ✔  (no threads)`);
    expect(next(s)).toBe("verify");
  });

  it("resolved threads are counted in the note", () => {
    const out = lines({ ...base, commitsAhead: 1, pr: 90, threads: { open: 0, resolved: 3 } });
    expect(out[5]).toContain("✔  (3 resolved)");
  });

  it("open threads leave resolve unticked, name the blocker, and stay next", () => {
    const s = { ...base, commitsAhead: 1, pr: 90, threads: { open: 2, resolved: 1 } };
    const out = lines(s);
    expect(out[5]).toBe(`resolve-review-suggestions #90 in ${WT}  (blocked: 2 unresolved review threads)`);
    expect(out[5]).not.toContain("✔");
    expect(next(s)).toBe("resolve-review-suggestions");
    expect(renderRungs({ ...s, threads: { open: 1, resolved: 0 } })).toContain("1 unresolved review thread)");
  });

  it("no review yet: resolve stays unticked, waiting, and is the next rung", () => {
    const s = { ...base, commitsAhead: 1, pr: 90, reviewed: false, threads: { open: 0, resolved: 0 } };
    expect(lines(s)[5]).toBe(`resolve-review-suggestions #90 in ${WT}  (awaiting review)`);
    expect(next(s)).toBe("resolve-review-suggestions");
  });

  it("unreadable threads never tick resolve", () => {
    const out = lines({ ...base, commitsAhead: 1, pr: 90, threads: null });
    expect(out[5]).toBe(`resolve-review-suggestions #90 in ${WT}  (review threads unreadable)`);
  });

  it("verify ticks only when the recorded sha is the head", () => {
    const s = { ...base, commitsAhead: 1, pr: 90, threads: { open: 0, resolved: 0 }, verifiedSha: "abc1234def", head: "abc1234def" };
    expect(lines(s)[6]).toBe(`verify ${WT}  ✔  (pass on abc1234)`);
    expect(next(s)).toBe("finish-work");
  });

  it("a new commit un-ticks verify", () => {
    const s = { ...base, commitsAhead: 2, pr: 90, threads: { open: 0, resolved: 0 }, verifiedSha: "abc1234def", head: "fff9999" };
    expect(lines(s)[6]).toBe(`verify ${WT}  (stale: head moved since the last pass)`);
    expect(next(s)).toBe("verify");
  });

  it("finish-work is never ticked and carries the canonical root", () => {
    const s = { ...base, commitsAhead: 1, pr: 90, threads: { open: 0, resolved: 0 }, verifiedSha: "abc1234def" };
    const last = lines(s).at(-1);
    expect(last).toBe("finish-work #84 — Run from the canonical root C:\\repo\\adu-dev, waits for Verify, merges, and tears down the worktree");
    expect(last).not.toContain("✔");
  });

  it("no worktree: start-work unticked and next", () => {
    expect(next({ ...base, worktree: null })).toBe("start-work");
  });
});
