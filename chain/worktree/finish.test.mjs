// finish() against a scripted world: every refusal, the happy path, and the re-run after a merge.
// Time is fake: sleep advances the clock, so a deadline costs nothing.
import { describe, expect, it } from "../test-kit.mjs";
import { finish, LIMITS, POLL_MS, Stop } from "./finish.mjs";

const SHA = "a".repeat(40);
const MERGED = "b".repeat(40);
const TREE = { path: "/w/feat-7-x", branch: "feat/7-x" };
const PR = { number: 9, state: "open", draft: true, merged: false, title: "feat: x", node_id: "PR_n", head: { ref: "feat/7-x", sha: SHA }, base: { ref: "main" } };

/** A world where everything is fine, and `over` breaks one thing. */
function world(over = {}) {
  const calls = [];
  const lines = [];
  const asked = [];
  let clock = 0;
  const w = {
    pr: { ...PR },
    prs: [{ ...PR }],
    tree: TREE,
    cwdLinked: false,
    branch: "main",
    dirty: false,
    head: SHA,
    pullFails: false,
    threads: 0,
    threadsThrow: false,
    behind: 0,
    readyFails: false,
    checks: () => ({ state: "ok", reason: "verify passed; conventions passed" }),
    gate: () => ({ ok: true, reason: `Copilot reviewed ${SHA}` }),
    mergeMethod: () => "squash",
    mergeFails: false,
    teardown: { ok: true, reason: "" },
    tipAfterTeardown: null,
    localTip: null,
    next: () => [],
    ports: [],
    install: null,
    review: "copilot",
    localReview: () => ({ ok: true, reason: "on record" }),
    unreported: () => [],
    ...over,
  };
  const env = {
    base: "main",
    review: w.review,
    root: "/r",
    cwd: "/r",
    log: (l) => lines.push(l),
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    inLinkedWorktree: () => w.cwdLinked,
    currentBranch: () => w.branch,
    trees: () => (w.tree ? [w.tree] : []),
    api: ([route]) => {
      calls.push(`api ${route}`);
      if (/\/pulls\?head=/.test(route)) return w.prs;
      if (/\/pulls\/\d+$/.test(route)) {
        // marking ready flips draft; update-branch moves the head
        return { ...w.pr, draft: calls.includes("markReady") ? false : w.pr.draft, head: { ...w.pr.head, sha: calls.includes("updateBranch") ? "c".repeat(40) : w.pr.head.sha } };
      }
      throw new Error(`unexpected ${route}`);
    },
    pages: () => w.prs,
    dirty: () => w.dirty,
    head: () => (calls.includes("updateBranch") ? "c".repeat(40) : w.head),
    pull: () => { calls.push("pull"); if (w.pullFails) throw new Error("not a fast-forward"); },
    branchTip: () => (calls.includes("teardown") ? w.tipAfterTeardown : w.localTip),
    openThreads: () => { if (w.threadsThrow) throw new Error("HTTP 403"); return w.threads; },
    behindBy: () => w.behind,
    updateBranch: () => calls.push("updateBranch"),
    localReview: (tree, sha, waiver) => { calls.push(`localReview ${sha.slice(0, 1)}`); return w.localReview(sha, waiver); },
    markReady: () => { if (w.readyFails) throw new Error("HTTP 403"); calls.push("markReady"); },
    checksReader: () => (sha) => env.checks(sha),
    checks: (sha) => { calls.push(`checks ${sha.slice(0, 1)}`); return w.checks(); },
    unreported: (sha) => { calls.push(`unreported ${sha.slice(0, 1)}`); return w.unreported(); },
    gate: (pr, sha) => { calls.push(`gate ${sha.slice(0, 1)}`); return w.gate(); },
    mergeMethod: async (sha) => w.mergeMethod(sha),
    merge: (pr, title, sha, method) => { if (w.mergeFails) throw new Error("Head branch was modified"); calls.push(`merge ${title} ${sha.slice(0, 1)}${method === "squash" ? "" : ` as ${method}`}`); return MERGED; },
    teardown: async () => { calls.push("teardown"); return w.teardown; },
    sync: () => { calls.push("sync"); if (w.syncFails) throw new Error("not a fast-forward"); },
    install: () => { calls.push("install"); return w.install; },
    remoteBranchGone: () => true,
    deployStatus: () => ({ total: 0, state: "pending" }),
    ports: async () => w.ports,
    next: (finished) => { asked.push({ finished, tornDown: calls.includes("teardown") }); return w.next(); },
  };
  return { env, calls, lines, asked, w, clock: () => clock };
}

const refusal = async (fn) => {
  try {
    await fn();
  } catch (e) {
    expect(e instanceof Stop).toBe(true);
    return e;
  }
  throw new Error("expected finish to refuse");
};

describe("finish: refuses before touching anything", () => {
  it("from inside a linked worktree", async () => {
    const { env, calls } = world({ cwdLinked: true });
    const e = await refusal(() => finish("7", env));
    expect(e.message).toMatch(/linked worktree/);
    expect(e.next).toContain("finish 7");
    expect(calls).toEqual([]);
  });

  it.each(["feature", ""])("when the main checkout is on %s", async (branch) => {
    const { env, calls } = world({ branch });
    const e = await refusal(() => finish("7", env));
    expect(e.message).toMatch(/not main/);
    expect(calls).toEqual([]);
  });
});

describe("finish: resolving the PR", () => {
  it("a branch with no PR points at make-pr", async () => {
    const { env } = world({ prs: [] });
    expect((await refusal(() => finish("7", env))).next).toMatch(/make-pr/);
  });

  it("a closed, unmerged PR stops and does not force", async () => {
    const { env, calls } = world({ prs: [{ ...PR, state: "closed" }], pr: { ...PR, state: "closed" } });
    const e = await refusal(() => finish("7", env));
    expect(e.message).toMatch(/closed without merging/);
    expect(calls.includes("teardown")).toBe(false);
  });

  it("two worktrees for one issue is ambiguous", async () => {
    const { env } = world();
    env.trees = () => [TREE, { path: "/w/fix-7-y", branch: "fix/7-y" }];
    expect((await refusal(() => finish("7", env))).message).toMatch(/2 worktrees/);
  });

  it("an open PR whose worktree is gone cannot be checked", async () => {
    const open = { ...PR, head: { ref: "feat/7-x", repo: { full_name: "o/r" } }, base: { ref: "main", repo: { full_name: "o/r" } } };
    const { env } = world({ tree: null, prs: [open] });
    expect((await refusal(() => finish("7", env))).message).toMatch(/worktree is gone/);
  });

  it("no worktree and no merged PR has nothing to finish", async () => {
    const { env } = world({ tree: null, prs: [] });
    const e = await refusal(() => finish("7", env));
    expect(e.message).toMatch(/no worktree and no merged PR/);
    expect(e.next).toBe("nothing to finish; check the issue number"); // the label could not be read
  });

  describe("a ticket and the no-diff label", () => {
    const next = async (issue, over) => {
      const { env } = world({ prs: [], ...over });
      const { api } = env;
      env.api = (args) => (args[0].endsWith("/issues/7") ? issue : api(args));
      return (await refusal(() => finish("7", env))).next;
    };
    const labels = [{ name: "no-diff" }];

    it("open: close it as the rung block says", async () => {
      expect(await next({ state: "open", labels }, { tree: null })).toMatch(/labelled `no-diff`: once its result is on the issue, close it with the command in the rung block/);
    });
    it("closed: it is done", async () => {
      expect(await next({ state: "closed", labels }, { tree: null })).toMatch(/closed, so it is done/);
    });
    it("with a worktree: the label or the worktree goes, never make-pr", async () => {
      const to = await next({ state: "open", labels });
      expect(to).toMatch(/take the label off if feat\/7-x is wanted, else remove \/w\/feat-7-x/);
      expect(to).not.toContain("make-pr");
    });
    it("without the label nothing changes", async () => {
      expect(await next({ state: "open", labels: [] })).toBe("/make-pr from /w/feat-7-x");
      expect(await next({ state: "open", labels: [] }, { tree: null })).toBe("nothing to finish; check the issue number");
    });
  });
});

describe("finish: the worktree and the threads, before CI starts", () => {
  it("a dirty worktree", async () => {
    const { env, calls } = world({ dirty: true });
    expect((await refusal(() => finish("7", env))).message).toMatch(/uncommitted/);
    expect(calls.includes("markReady")).toBe(false);
  });

  it("a worktree that cannot fast-forward", async () => {
    const { env } = world({ pullFails: true });
    expect((await refusal(() => finish("7", env))).message).toMatch(/could not fast-forward/);
  });

  it("a worktree not at the PR head", async () => {
    const { env, calls } = world({ head: "d".repeat(40) });
    expect((await refusal(() => finish("7", env))).message).toMatch(/unpushed or diverged/);
    expect(calls.includes("markReady")).toBe(false);
  });

  it("an unresolved thread, with the draft still a draft", async () => {
    const { env, calls } = world({ threads: 2 });
    const e = await refusal(() => finish("7", env));
    expect(e.message).toMatch(/2 unresolved review threads/);
    expect(e.next).toMatch(/resolve-review-suggestions 9/);
    expect(calls.includes("markReady")).toBe(false);
  });

  it("threads that cannot be read refuse, never pass", async () => {
    const { env } = world({ threadsThrow: true });
    expect((await refusal(() => finish("7", env))).message).toMatch(/could not read the review threads/);
  });
});

describe("finish: ready and checks", () => {
  it("a draft that cannot be marked ready says to press the button", async () => {
    const { env } = world({ readyFails: true });
    expect((await refusal(() => finish("7", env))).next).toMatch(/Ready for review/);
  });

  it("a red check is a verdict, not retried", async () => {
    const { env, calls } = world({ checks: () => ({ state: "fail", reason: "verify concluded failure" }) });
    const e = await refusal(() => finish("7", env));
    expect(e.message).toMatch(/verify concluded failure/);
    expect(calls.filter((c) => c.startsWith("checks")).length).toBe(1);
    expect(calls.some((c) => c.startsWith("merge"))).toBe(false);
  });

  it("checks that never go green end at the deadline", async () => {
    const { env, clock } = world({ checks: () => ({ state: "wait", reason: "verify is queued" }) });
    const e = await refusal(() => finish("7", env));
    expect(e.message).toMatch(/not green .* after 20 minutes \(verify is queued\)/);
    expect(clock() <= LIMITS.checks).toBe(true);
  });

  it("a cancelled check ends the wait like a failed one", async () => {
    const { env, calls } = world({ checks: () => ({ state: "cancelled", reason: "verify concluded cancelled" }) });
    expect((await refusal(() => finish("7", env))).message).toMatch(/verify concluded cancelled/);
    expect(calls.filter((c) => c.startsWith("checks")).length).toBe(1);
  });

  it("waits as long as the config says", async () => {
    const { env, clock } = world({ checks: () => ({ state: "wait", reason: "verify is queued" }) });
    env.checksMs = 45 * 60_000;
    expect((await refusal(() => finish("7", env))).message).toMatch(/not green .* after 45 minutes/);
    expect(clock()).toBe(45 * 60_000);
  });

  it("reports the checks that passed by their own names", async () => {
    const { env, lines } = world({ checks: () => ({ state: "ok", reason: "Build / web passed; lint was skipped on the ready PR" }) });
    await finish("7", env);
    expect(lines).toContain("ok    checks    Build / web passed; lint was skipped on the ready PR, on aaaaaaa");
  });

  it("a check read that keeps failing is a refusal at the deadline, not a merge", async () => {
    const { env, calls } = world();
    env.checks = () => { throw new Error("HTTP 502"); };
    expect((await refusal(() => finish("7", env))).message).toMatch(/could not read: HTTP 502/);
    expect(calls.some((c) => c.startsWith("merge"))).toBe(false);
  });
});

describe("finish: what to run next after a dirty worktree, unpushed commits or a red check", () => {
  const AGAIN = "then node scripts/worktree.mjs finish 7";
  const GATE = "a new head needs a Copilot review or an owner waiver, unless only review-fix commits or base merges follow a reviewed one: docs/agents/copilot-review.md";
  const LOCAL = "a new head needs its own review on record, or an owner waiver: docs/agents/copilot-review.md";
  const RED = { state: "fail", reason: "verify concluded failure" };
  const beforeChecks = [
    { name: "a dirty worktree", over: { dirty: true }, fix: "commit and push them" },
    { name: "unpushed or diverged commits", over: { head: "d".repeat(40) }, fix: "push or discard them" },
  ];
  const redCheck = { name: "a red check", over: { checks: () => RED }, fix: "fix it in /w/feat-7-x, push" };
  const cases = [...beforeChecks, redCheck];

  it.each(cases)("local mode, $name: also says a new head needs its review on record", async ({ over, fix }) => {
    const { env } = world({ ...over, review: "local" });
    expect((await refusal(() => finish("7", env))).next).toBe(`${fix} (${LOCAL}), ${AGAIN}`);
  });

  it.each(cases)("copilot mode, $name: also says what a new head needs", async ({ over, fix }) => {
    const { env } = world({ ...over, review: "copilot" });
    expect((await refusal(() => finish("7", env))).next).toBe(`${fix} (${GATE}), ${AGAIN}`);
  });

  it.each(beforeChecks)("$name with a thread open: names the station too", async ({ over, fix }) => {
    const { env } = world({ ...over, threads: 1, review: "local" });
    expect((await refusal(() => finish("7", env))).next).toBe(`${fix} (${LOCAL}), /resolve-review-suggestions 9, ${AGAIN}`);
  });

  it("a red check with a thread that landed while the checks ran: names the station too", async () => {
    const { env, w } = world({ review: "local" });
    env.checks = () => { w.threads = 1; return RED; };
    expect((await refusal(() => finish("7", env))).next).toBe(`${redCheck.fix} (${LOCAL}), /resolve-review-suggestions 9, ${AGAIN}`);
  });

  it("threads that cannot be read keep the refusal, and the hint says so", async () => {
    const { env } = world({ dirty: true, threadsThrow: true, review: "local" });
    const e = await refusal(() => finish("7", env));
    expect(e.message).toMatch(/uncommitted or untracked files/);
    expect(e.next).toBe(`commit and push them (${LOCAL}), /resolve-review-suggestions 9 if a review thread is open (they could not be read), ${AGAIN}`);
  });
});

describe("finish: an unresolved thread on its own", () => {
  it.each(["local", "copilot"])("%s mode names the station", async (review) => {
    const { env } = world({ threads: 1, review });
    expect((await refusal(() => finish("7", env))).next).toBe("/resolve-review-suggestions 9");
  });
});

describe("finish: the Copilot gate", () => {
  it("polls a pending review until it lands", async () => {
    let n = 0;
    const { env, calls } = world({ gate: () => (++n < 3 ? { ok: false, requested: true, reason: "requested but not yet submitted" } : { ok: true, reason: "Copilot reviewed it" }) });
    await finish("7", env);
    expect(n).toBe(3);
    expect(calls.some((c) => c.startsWith("merge"))).toBe(true);
  });

  it("a review never requested is polled for 5 minutes, then the owner is asked", async () => {
    let n = 0;
    const { env } = world({ gate: () => (++n, { ok: false, requested: false, reason: "Copilot review never requested" }) });
    const e = await refusal(() => finish("7", env));
    expect(n).toBe(LIMITS.listed / POLL_MS + 1);
    expect(e.next).toMatch(/re-request Copilot/);
  });

  it("a failed Copilot run stops at once, without the grace period", async () => {
    let n = 0;
    const { env } = world({ gate: () => (++n, { ok: false, requested: false, failed: true, reason: "Copilot's review run ended in startup_failure" }) });
    const e = await refusal(() => finish("7", env));
    expect(n).toBe(1);
    expect(e.next).toMatch(/re-request Copilot/);
  });

  it("a head that moved stops at once", async () => {
    let n = 0;
    const { env } = world({ gate: () => (++n, { ok: false, moved: true, reason: "head moved" }) });
    await refusal(() => finish("7", env));
    expect(n).toBe(1);
  });

  it("a waiver for an older head pins the gate to that head, even if the PR head would otherwise pass", async () => {
    const seen = [];
    const { env, calls } = world();
    env.gate = (pr, sha) => {
      seen.push(sha);
      // The real gate checks expectedHead first: a different pinned head is refused before any review lookup.
      return sha === SHA ? { ok: true, reason: "Copilot reviewed it" } : { ok: false, moved: true, reason: "head moved" };
    };
    const stale = "d".repeat(40);
    await refusal(() => finish("7", env, { waiver: { reason: "no credits", sha: stale } }));
    expect(seen).toEqual([stale]);
    expect(calls.some((c) => c.startsWith("merge"))).toBe(false);
  });

  it("no review by the deadline leaves the decision to the owner", async () => {
    const { env, calls } = world({ gate: () => ({ ok: false, reason: "cannot tell" }) });
    const e = await refusal(() => finish("7", env));
    expect(e.message).toMatch(/no Copilot review .* after 15 minutes/);
    expect(e.next).toMatch(/owner decides/);
    expect(calls.some((c) => c.startsWith("merge"))).toBe(false);
  });

  it("a thread that opened during the checks is caught after the gate", async () => {
    const opened = [];
    const { env, calls } = world();
    env.openThreads = () => { opened.push(1); return opened.length === 1 ? 0 : 1; };
    expect((await refusal(() => finish("7", env))).message).toMatch(/1 unresolved review thread .*while the checks ran/);
    expect(calls.some((c) => c.startsWith("merge"))).toBe(false);
  });
});

describe("finish: local review mode", () => {
  const unrecorded = { ok: false, unrecorded: true, reason: "no review on record" };

  it("a head with no review on record stops before anything changes on GitHub, and names what records it", async () => {
    const { env, calls } = world({ review: "local", behind: 1, localReview: () => unrecorded });
    const e = await refusal(() => finish("7", env));
    expect(e.message).toBe("no review on record");
    expect(e.next).toContain(`node scripts/worktree.mjs reviewed ${SHA}`);
    expect(e.next).toContain("in /w/feat-7-x: /code-review");
    expect(e.next).toContain("from the main checkout (/r): node scripts/worktree.mjs finish 7");
    expect(e.next).toContain(`node scripts/worktree.mjs finish 7 --waive-review "<reason>" --head ${SHA}`);
    expect(calls).not.toContain("updateBranch");
    expect(calls).not.toContain("markReady");
  });

  it("a head on record merges", async () => {
    const { env, calls } = world({ review: "local" });
    await finish("7", env);
    expect(calls).toContain("merge feat: x a");
  });

  it("the head an update of the branch made is checked too, while the PR is still a draft", async () => {
    const { env, calls } = world({ review: "local", behind: 1, localReview: (sha) => (sha === SHA ? { ok: true, reason: "on record" } : unrecorded) });
    const e = await refusal(() => finish("7", env));
    expect(e.next).toContain(`--head ${"c".repeat(40)}`);
    expect(calls).not.toContain("markReady");
  });

  it("passes the owner's waiver on, and a refused one stops before the PR is ready", async () => {
    const waiver = { reason: "no credits", sha: SHA };
    const seen = [];
    const { env, calls } = world({ review: "local", localReview: (sha, given) => { seen.push(given); return { ok: false, waiverRefused: true, reason: "only a repository admin" }; } });
    expect((await refusal(() => finish("7", env, { waiver }))).message).toMatch(/only a repository admin/);
    expect(seen).toEqual([waiver]);
    expect(calls).not.toContain("markReady");
  });

  it("a waiver the head did not need is refused with the plain command, not a second review", async () => {
    const { env } = world({ review: "local", localReview: () => ({ ok: false, waiverRefused: true, reason: "it needs no waiver" }) });
    expect((await refusal(() => finish("7", env, { waiver: { reason: "r", sha: "d".repeat(40) } }))).next).toBe("node scripts/worktree.mjs finish 7");
  });

  it("an unrecorded head at the gate stops at once: no review is on its way", async () => {
    let n = 0;
    const { env, calls } = world({ review: "local", gate: () => (++n, unrecorded) });
    const e = await refusal(() => finish("7", env));
    expect(n).toBe(1);
    expect(e.next).toContain(`node scripts/worktree.mjs reviewed ${SHA}`);
    expect(calls).not.toContain("merge feat: x a");
  });

  it("a gate that keeps failing says so, and does not send the owner to decide on a review", async () => {
    const { env, calls } = world({ review: "local", gate: () => { throw new Error("could not resolve host"); } });
    const e = await refusal(() => finish("7", env));
    expect(e.message).toBe("the review gate for aaaaaaa did not complete in 15 minutes (could not read: could not resolve host)");
    expect(e.next).toBe("node scripts/worktree.mjs finish 7");
    expect(calls).not.toContain("merge feat: x a");
  });

  it("copilot mode does not ask for a record", async () => {
    const { env, calls } = world({ localReview: () => unrecorded });
    await finish("7", env);
    expect(calls).not.toContain("localReview a");
  });
});

describe("finish: merging and tearing down", () => {
  it("marks ready, checks, gates, merges pinned to the cleared head, then tears down and syncs", async () => {
    const { env, calls, lines } = world();
    await finish("7", env);
    const order = calls.filter((c) => !c.startsWith("api"));
    expect(order).toEqual(["pull", "markReady", "checks a", "gate a", "merge feat: x a", "teardown", "sync", "install"]);
    expect(lines.map((l) => l.split(/\s+/)[1])).toEqual(["checkout", "resolve", "local", "checks", "gate", "merge", "teardown", "sync", "deploy"]);
  });

  it("merges with the title as it is at merge time, not as it was when the PR was read", async () => {
    const { env, calls, w } = world();
    // the owner corrects the title while finish waits on the checks
    env.checks = (sha) => { calls.push(`checks ${sha.slice(0, 1)}`); w.pr = { ...w.pr, title: "fix: corrected" }; return { state: "ok", reason: "passed" }; };
    await finish("7", env);
    expect(calls.filter((c) => c.startsWith("merge"))).toEqual(["merge fix: corrected a"]);
  });

  it("a PR that is already ready is not marked ready again", async () => {
    const { env, calls } = world({ pr: { ...PR, draft: false } });
    await finish("7", env);
    expect(calls.includes("markReady")).toBe(false);
  });

  it("a branch behind main is updated first and the new head is what gets gated and merged", async () => {
    const { env, calls } = world({ behind: 3 });
    await finish("7", env);
    const order = calls.filter((c) => !c.startsWith("api") && c !== "pull");
    expect(order).toEqual(["updateBranch", "unreported c", "markReady", "checks c", "gate c", "merge feat: x c", "teardown", "sync", "install"]);
  });

  it("a behind draft whose own run never appears is not marked ready", async () => {
    const { env, calls } = world({ behind: 1, unreported: () => ["verify"] });
    expect((await refusal(() => finish("7", env))).message).toMatch(/draft run .* did not appear .*no run of verify/);
    expect(calls.includes("markReady")).toBe(false);
  });

  it("an update-branch that never moves the head refuses", async () => {
    const { env } = world({ behind: 1 });
    env.updateBranch = () => {};
    env.api = ([route]) => (/\/pulls\?head=/.test(route) ? [PR] : PR);
    expect((await refusal(() => finish("7", env))).message).toMatch(/head did not move/);
  });

  it("merges by the method the repo answers for the cleared head, and says which", async () => {
    const asked = [];
    const { env, calls, lines } = world({ behind: 1, mergeMethod: (sha) => { asked.push(sha); return "merge"; } });
    await finish("7", env);
    expect(asked).toEqual(["c".repeat(40)]);
    expect(calls).toContain("merge feat: x c as merge");
    expect(lines).toContain(`ok    merge     merged as ${MERGED.slice(0, 7)}`);
  });

  it("no usable answer refuses before the merge, with the reason", async () => {
    const { env, calls } = world({ mergeMethod: () => { throw new Error("it printed: > x\nrebase"); } });
    const e = await refusal(() => finish("7", env));
    expect(e.message).toContain("it printed: > x\nrebase");
    expect(e.next).toContain("finish 7");
    expect(calls.filter((c) => c.startsWith("merge") || c === "teardown")).toEqual([]);
  });

  it("a thread opened while the repo's command ran still stops the merge", async () => {
    const { env, calls, w } = world({ mergeMethod: () => { w.threads = 1; return "merge"; } });
    expect((await refusal(() => finish("7", env))).message).toMatch(/1 unresolved review thread/);
    expect(calls.filter((c) => c.startsWith("merge"))).toEqual([]);
  });

  it("a merge commit GitHub refuses names the setting that may forbid it", async () => {
    const { env } = world({ mergeFails: true, mergeMethod: () => "merge" });
    expect((await refusal(() => finish("7", env))).next).toMatch(/allow merge commits/);
  });

  it("a refused merge reports GitHub's reason and tears nothing down", async () => {
    const { env, calls } = world({ mergeFails: true });
    expect((await refusal(() => finish("7", env))).message).toMatch(/Head branch was modified/);
    expect(calls.includes("teardown")).toBe(false);
  });

  it("a branch that git -d keeps is reported with the command, never forced", async () => {
    const { env, calls } = world({ teardown: { ok: true, reason: "kept local branch feat/7-x (not fully merged)" }, tipAfterTeardown: SHA });
    const e = await refusal(() => finish("7", env));
    expect(e.message).toMatch(/kept local feat\/7-x/);
    expect(e.next).toContain("git branch -D feat/7-x");
    expect(calls.includes("sync")).toBe(false);
  });

  it("refuses a PR that targets another base, before any change", async () => {
    const { env, calls } = world({ pr: { ...PR, base: { ref: "release" } } });
    expect((await refusal(() => finish("7", env))).message).toMatch(/targets release, not main/);
    expect(calls.some((c) => c === "pull" || c === "markReady" || c.startsWith("merge"))).toBe(false);
  });

  it("a commit made while the checks ran is kept: no teardown, no advice to force-delete", async () => {
    const later = "e".repeat(40);
    const { env, calls } = world({ localTip: later });
    const e = await refusal(() => finish("7", env));
    expect(e.message).toMatch(/later work lives there/);
    expect(/branch -D/.test(e.next)).toBe(false);
    expect(calls.includes("teardown")).toBe(false);
  });

  it("a branch that moved during teardown is never called safe to delete", async () => {
    const { env } = world({ teardown: { ok: true, reason: "kept local branch" }, tipAfterTeardown: "e".repeat(40) });
    const e = await refusal(() => finish("7", env));
    expect(e.message).toMatch(/later work lives there/);
    expect(/branch -D/.test(e.next)).toBe(false);
  });

  it("a probe answer that arrives after the deadline is not accepted", async () => {
    const { env, w } = world();
    w.checks = () => ({ state: "ok", reason: "late" });
    const slow = env.checks;
    env.checks = (sha) => { env.sleep(LIMITS.checks + 1); return slow(sha); };
    expect((await refusal(() => finish("7", env))).message).toMatch(/after the deadline/);
  });

  it("an unreadable deploy status refuses instead of reporting pending", async () => {
    const { env } = world();
    env.deployStatus = () => { throw new Error("HTTP 502"); };
    expect((await refusal(() => finish("7", env))).message).toMatch(/deploy status stayed unreadable/);
  });

  it("a worktree that stays behind the updated head refuses before checks", async () => {
    const { env, calls } = world({ behind: 1 });
    let n = 0;
    env.head = () => (n++ === 0 ? SHA : SHA); // never reaches the updated head
    expect((await refusal(() => finish("7", env))).message).toMatch(/after the update/);
    expect(calls.some((c) => c.startsWith("checks"))).toBe(false);
  });

  it.each([true, false])("the check reader is told which PR it is for, and whether it was a draft a moment ago: %s", async (draft) => {
    const { env } = world({ pr: { ...PR, draft } });
    const asked = [];
    env.checksReader = (of) => { asked.push(of); return () => ({ state: "ok", reason: "passed" }); };
    await finish("7", env);
    expect(asked).toEqual([{ pr: 9, fromDraft: draft }]);
  });

  it("a failed teardown says the PR is already merged", async () => {
    const { env } = world({ teardown: { ok: false, reason: "has uncommitted files" } });
    expect((await refusal(() => finish("7", env))).next).toMatch(/already merged/);
  });
});

describe("finish: a re-run after the merge", () => {
  const merged = { ...PR, state: "closed", merged: true, merged_at: "2026-01-02T00:00:00Z", draft: false, merge_commit_sha: MERGED };

  it("reports each configured port, and who holds one", async () => {
    const { env, lines } = world({ pr: { ...PR, state: "closed", merged: true, merge_commit_sha: MERGED }, prs: [{ ...PR, state: "closed", merged_at: "2026-12-24" }], ports: [{ label: "3000 (web)", free: true, detail: "" }, { label: "1337 (api)", free: false, detail: "pid 5: node" }] });
    await finish("7", env);
    expect(lines.filter((l) => l.startsWith("ok    port"))).toEqual(["ok    port      3000 (web) is free", "ok    port      1337 (api) is held, left running: pid 5: node"]);
  });

  it("goes straight to teardown, with no checks, gate or merge", async () => {
    const { env, calls } = world({ prs: [merged], pr: merged });
    await finish("7", env);
    expect(calls.filter((c) => !c.startsWith("api"))).toEqual(["teardown", "sync", "install"]);
  });

  it("refuses when the worktree holds later work", async () => {
    const { env, calls } = world({ prs: [merged], pr: merged, head: "d".repeat(40) });
    expect((await refusal(() => finish("7", env))).message).toMatch(/later work lives there/);
    expect(calls.includes("teardown")).toBe(false);
  });

  it("refuses a dirty worktree even though the PR is merged", async () => {
    const { env } = world({ prs: [merged], pr: merged, dirty: true });
    expect((await refusal(() => finish("7", env))).message).toMatch(/uncommitted/);
  });

  it("with the worktree gone, a local branch ahead of the merged head refuses; an absent one is fine", async () => {
    const head = { ref: "feat/7-x", sha: SHA, repo: { full_name: "o/r" } };
    const done = { ...merged, head, base: { ref: "main", repo: { full_name: "o/r" } } };
    const ahead = world({ tree: null, prs: [done], pr: done, localTip: "d".repeat(40) });
    expect((await refusal(() => finish("7", ahead.env))).message).toMatch(/later work lives there/);
    const absent = world({ tree: null, prs: [done], pr: done });
    await finish("7", absent.env);
    expect(absent.calls.includes("teardown")).toBe(true);
  });
});

describe("finish: the main checkout's dependencies", () => {
  it("reports the install that followed a lockfile change, between the sync and the deploy", async () => {
    const { env, lines } = world({ install: { ok: true, detail: "ran npm ci for package-lock.json" } });
    await finish("7", env);
    const at = lines.findIndex((l) => l.startsWith("ok    sync"));
    expect(lines[at + 1]).toBe("ok    install   ran npm ci for package-lock.json");
    expect(lines[at + 2]).toMatch(/^ok {4}deploy/);
  });

  it("a failed install is a warning that says to re-run, and the rest is still reported", async () => {
    const { env, lines } = world({ install: { ok: false, detail: "pnpm install for pnpm-lock.yaml exited 1" }, next: () => ["next: #8"] });
    await finish("7", env);
    expect(lines).toContain("warn  install   pnpm install for pnpm-lock.yaml exited 1. The PR is merged; fix that, then node scripts/worktree.mjs finish 7");
    expect(lines.at(-1)).toBe("next: #8");
  });

  it("a sync that failed says to re-run, and installs nothing", async () => {
    const { env, calls } = world({ syncFails: true });
    const e = await refusal(() => finish("7", env));
    expect(e.message).toMatch(/merged and torn down, but main did not sync/);
    expect(e.next).toMatch(/node scripts\/worktree\.mjs finish 7: it pulls, and installs/);
    expect(calls).not.toContain("install");
  });

  it("a remote branch that cannot be read is a note, and the install still runs", async () => {
    const { env, calls, lines } = world();
    env.remoteBranchGone = () => { throw new Error("could not resolve host"); };
    await finish("7", env);
    expect(lines).toContain("ok    sync      main fast-forwarded; could not read whether remote feat/7-x is gone (could not resolve host)");
    expect(calls).toContain("install");
  });
});

describe("finish: the next ticket", () => {
  it("is printed last, after teardown, with the finished issue passed along", async () => {
    const { env, asked, lines } = world({ next: () => ["next: #8 feat: y", "      start-work #8"] });
    await finish("7", env);
    expect(lines.slice(-2)).toEqual(["next: #8 feat: y", "      start-work #8"]);
    expect(asked).toEqual([{ finished: "7", tornDown: true }]);
  });

  it("an unreadable sprint does not turn a landed PR into a refusal", async () => {
    const { env, lines } = world({ next: () => { throw new Error("HTTP 502"); } });
    await finish("7", env);
    expect(lines.at(-1)).toBe("next: could not read the next ticket (HTTP 502); run: node scripts/worktree.mjs next");
  });

  it("is not printed when finish refuses", async () => {
    const { env, asked } = world({ dirty: true });
    await refusal(() => finish("7", env));
    expect(asked).toEqual([]);
  });
});
