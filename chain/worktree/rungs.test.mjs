import { describe, expect, it } from "../test-kit.mjs";

import { renderNoDiffRungs, renderRungs } from "./rungs.mjs";

const WT = "C:\\repo\\worktrees\\feat-84-x";
const base = { issue: 84, worktree: WT, root: "C:\\repo\\adu-dev", commitsAhead: 0, gates: { verify: true, review: true }, pr: null, threads: null, prReviewed: true, merged: false, tornDown: false };
const lines = (s) => renderRungs(s).split("\n");
const next = (s) => /← next: (\S+)/.exec(lines(s)[0])[1];

describe("renderRungs", () => {
  it("fresh worktree: start-work ticked, implement next", () => {
    const out = lines(base);
    expect(out[0]).toBe("Rungs for Issue 84   ← next: implement");
    expect(out[2]).toBe("start-work #84  ✔");
    expect(out[3]).toBe(`implement #84 in ${WT}`);
  });

  it("commits ahead with verify and review on record tick implement; pre-PR keeps the placeholder", () => {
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
    expect(next(s)).toBe("finish-work");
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
    const s = { ...base, commitsAhead: 1, pr: 90, prReviewed: false, threads: { open: 0, resolved: 0 } };
    expect(lines(s)[5]).toBe(`resolve-review-suggestions #90 in ${WT}  (awaiting review)`);
    expect(next(s)).toBe("resolve-review-suggestions");
  });

  it("unreadable threads never tick resolve", () => {
    const out = lines({ ...base, commitsAhead: 1, pr: 90, threads: null });
    expect(out[5]).toBe(`resolve-review-suggestions #90 in ${WT}  (review threads unreadable)`);
  });

  const FINISH = "finish-work #84 — Run from the canonical root C:\\repo\\adu-dev, waits for Verify, merges, and tears down the worktree";
  const resolvedState = { ...base, commitsAhead: 1, pr: 90, threads: { open: 0, resolved: 2 } };

  it("has no verify rung: finish-work follows resolve, unticked until the merge", () => {
    const out = lines(resolvedState);
    expect(out[6]).toBe(FINISH);
    expect(out.slice(7)).toEqual(["    terminal:", "      cd C:\\repo\\adu-dev; node scripts/worktree.mjs finish 84", "    Claude Code:", "      /finish-work 84"]);
  });

  it("merged and torn down: the whole block is ticked, with the path the worktree had", () => {
    const s = { ...resolvedState, merged: true, tornDown: true };
    expect(renderRungs(s)).toBe(
      [
        "Rungs for Issue 84   ← next: none",
        "",
        "start-work #84  ✔",
        `implement #84 in ${WT}  ✔`,
        `make-pr from ${WT}  ✔  (PR #90)`,
        `resolve-review-suggestions #90 in ${WT}  ✔  (2 resolved)`,
        `${FINISH}  ✔`,
      ].join("\n"),
    );
  });

  it("merged with the worktree still there: finish-work is not done", () => {
    const s = { ...resolvedState, merged: true, tornDown: false };
    expect(lines(s)[6]).toBe(FINISH);
    expect(next(s)).toBe("finish-work");
  });

  it("merged where threads cannot be read still ticks resolve", () => {
    const out = lines({ ...resolvedState, merged: true, tornDown: true, threads: null });
    expect(out[5]).toBe(`resolve-review-suggestions #90 in ${WT}  ✔`);
  });

  it("no worktree: start-work unticked and next", () => {
    expect(next({ ...base, worktree: null })).toBe("start-work");
  });
});

describe("renderRungs implement evidence", () => {
  const VERIFY = "npm run verify";
  const REVIEW = "/code-review and any review skill CLAUDE.md names, then node scripts/worktree.mjs reviewed <head sha>";
  const ahead = { ...base, commitsAhead: 1 };

  it.each([
    { gates: { verify: false, review: false }, name: "neither recorded", note: `(not recorded for the head: ${VERIFY}; ${REVIEW})` },
    { gates: { verify: true, review: false }, name: "no review", note: `(not recorded for the head: ${REVIEW})` },
    { gates: { verify: false, review: true }, name: "no verify", note: `(not recorded for the head: ${VERIFY})` },
  ])("commits with $name: un-ticked, next, and the note says what to run", ({ gates, note }) => {
    expect(lines({ ...ahead, gates })[3]).toBe(`implement #84 in ${WT}  ${note}`);
    expect(next({ ...ahead, gates })).toBe("implement");
  });

  it("the note names the repo's own command for verify", () => {
    expect(lines({ ...ahead, verifyCommand: "pnpm run verify", gates: { verify: false, review: true } })[3]).toContain("(not recorded for the head: pnpm run verify)");
  });

  it("uncommitted changes: un-ticked whatever is on record, and the note says so", () => {
    const s = { ...ahead, dirty: true };
    expect(lines(s)[3]).toBe(`implement #84 in ${WT}  (uncommitted changes: commit them, then verify and review the new head)`);
    expect(next(s)).toBe("implement");
  });

  it("a record without a commit ticks nothing", () => {
    expect(next(base)).toBe("implement");
  });

  const stale = { ...ahead, gates: { verify: false, review: false }, pr: 90, threads: { open: 0, resolved: 0 } };

  it("local mode: a PR does not stand in for the record", () => {
    expect(next({ ...stale, review: "local" })).toBe("implement");
  });

  it("copilot mode: the PR keeps it ticked, later commits belong to the resolve station and the gate", () => {
    expect(lines(stale)[3]).toBe(`implement #84 in ${WT}  ✔`);
  });

  it("a merged PR ticks it whatever is on record", () => {
    expect(lines({ ...stale, review: "local", merged: true, tornDown: true })[3]).toBe(`implement #84 in ${WT}  ✔`);
  });
});

describe("renderRungs in local review mode", () => {
  const local = { ...base, review: "local", commitsAhead: 1, pr: 90, prReviewed: false, threads: { open: 0, resolved: 0 } };

  it("never lists resolve-review-suggestions, and next points at finish-work after make-pr", () => {
    const out = renderRungs(local);
    expect(out).not.toContain("resolve-review-suggestions");
    expect(out).toContain("← next: finish-work");
    expect(out.split("\n").length).toBe(10);
  });

  it("before a PR exists, next is make-pr and resolve is still absent", () => {
    const out = renderRungs({ ...local, pr: null, threads: null });
    expect(out).toContain("← next: make-pr");
    expect(out).not.toContain("resolve-review-suggestions");
  });

  it("copilot mode keeps the rung", () => {
    expect(renderRungs({ ...local, review: "copilot" })).toContain("resolve-review-suggestions #90");
  });
});

describe("renderRungs finish commands", () => {
  const SHA = "c1aee3d39b0deac30ee587e588b15dd1e114f171";
  const open = { ...base, commitsAhead: 1, pr: 90, threads: { open: 0, resolved: 0 }, headSha: SHA };

  it("copilot mode prints the waiver form with the live head sha", () => {
    const out = lines(open);
    expect(out.slice(-5)).toEqual([
      "    terminal:",
      "      cd C:\\repo\\adu-dev; node scripts/worktree.mjs finish 84",
      `      node scripts/worktree.mjs finish 84 --waive-review "<reason>" --head ${SHA}`,
      "    Claude Code:",
      "      /finish-work 84",
    ]);
  });

  it("local mode prints both ways to run it, with no waiver form", () => {
    const out = lines({ ...open, review: "local" });
    expect(out.slice(-4)).toEqual(["    terminal:", "      cd C:\\repo\\adu-dev; node scripts/worktree.mjs finish 84", "    Claude Code:", "      /finish-work 84"]);
  });

  it("no waiver without a full head sha, and none once finished", () => {
    expect(renderRungs({ ...open, headSha: null })).not.toContain("--waive-review");
    expect(renderRungs({ ...open, merged: true, tornDown: true })).not.toContain("node scripts");
    expect(renderRungs({ ...open, merged: true, tornDown: true })).not.toContain("/finish-work");
  });
});

describe("renderNoDiffRungs", () => {
  const ticket = { issue: 199, repo: "o/r", base: "main", claimedBy: ["me"], closed: false, branches: [] };
  const close = '      gh api --silent -X PATCH "repos/o/r/issues/199" -f state=closed -f state_reason=completed';

  it("claimed: start-work is ticked, the work is next, and the block says how to close", () => {
    expect(renderNoDiffRungs(ticket).split("\n")).toEqual([
      "Rungs for Issue 199   ← next: work",
      "",
      "start-work #199  ✔  (claimed by me)",
      "work #199 — labelled `no-diff`: no worktree and no PR, the result goes on the issue as a comment",
      "close #199 — once the result is on the issue",
      "    terminal:",
      close,
    ]);
  });

  it("unclaimed: start-work is next", () => {
    expect(renderNoDiffRungs({ ...ticket, claimedBy: [] })).toContain("← next: start-work\n\nstart-work #199\n");
  });

  it("closed: every rung is ticked, claimed or not, and there is nothing left to run", () => {
    const out = renderNoDiffRungs({ ...ticket, claimedBy: [], closed: true }).split("\n");
    expect(out).toEqual([
      "Rungs for Issue 199   ← next: none",
      "",
      "start-work #199  ✔",
      "work #199 — labelled `no-diff`: no worktree and no PR, the result goes on the issue as a comment  ✔",
      "close #199 — once the result is on the issue  ✔",
    ]);
  });

  it("a branch is reported with what it holds and what to do, also when closed or uncounted", () => {
    const branches = [{ name: "feat/199-x", ahead: 2, worktree: "C:\\wt" }, { name: "fix/199-y", ahead: null, worktree: null }, { name: "fix/199-z", ahead: 0, worktree: "C:\\z" }];
    const out = renderNoDiffRungs({ ...ticket, closed: true, branches });
    expect(out).toContain("← next: none");
    expect(out).toContain("note: feat/199-x has 2 commits not on origin/main, in C:\\wt\n");
    expect(out).toContain("note: fix/199-y has commits that could not be counted against origin/main (git fetch origin, then print this again)\n");
    expect(out).toContain("note: fix/199-z has 0 commits not on origin/main, in C:\\z\n");
    expect(out).toMatch(/take the `no-diff` label off for the usual rungs, or remove what is not needed$/);
  });
});
