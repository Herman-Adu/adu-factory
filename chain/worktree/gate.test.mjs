import { describe, expect, it } from "../test-kit.mjs";

import { COPILOT, copilotReviewVerdict, localReviewVerdict } from "./gate.mjs";

const HEAD = "5126106aaaa";
const review = (commit_id, login = COPILOT, state = "COMMENTED") => ({ user: { login }, commit_id, state });

describe("copilotReviewVerdict", () => {
  it("passes when Copilot reviewed the head", () => {
    expect(copilotReviewVerdict({ reviews: [review(HEAD)], head: HEAD }).ok).toBe(true);
  });

  it("fails closed with no reviews at all", () => {
    const v = copilotReviewVerdict({ reviews: [], head: HEAD });
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/no Copilot review/i);
  });

  it("fails when Copilot only reviewed an older commit (adu-dev#68)", () => {
    const v = copilotReviewVerdict({ reviews: [review("old1")], head: HEAD });
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/old1|older/);
  });

  it("ignores reviews by anyone else on the head", () => {
    expect(copilotReviewVerdict({ reviews: [review(HEAD, "someone")], head: HEAD }).ok).toBe(false);
  });

  it("ignores pending (unsubmitted) reviews", () => {
    expect(copilotReviewVerdict({ reviews: [review(HEAD, COPILOT, "PENDING")], head: HEAD }).ok).toBe(false);
  });

  it("fails without a head sha", () => {
    expect(copilotReviewVerdict({ reviews: [review(HEAD)], head: "" }).ok).toBe(false);
  });

  it("ignores dismissed reviews", () => {
    expect(copilotReviewVerdict({ reviews: [review(HEAD, COPILOT, "DISMISSED")], head: HEAD }).ok).toBe(false);
  });

  it("counts a CHANGES_REQUESTED review: the head was reviewed, threads are a separate gate", () => {
    expect(copilotReviewVerdict({ reviews: [review(HEAD, COPILOT, "CHANGES_REQUESTED")], head: HEAD }).ok).toBe(true);
  });

  describe("pinned head", () => {
    it("refuses when the head moved since the sha the caller cleared", () => {
      const v = copilotReviewVerdict({ reviews: [review(HEAD)], head: HEAD, expectedHead: "other" });
      expect(v.ok).toBe(false);
      expect(v.reason).toMatch(/moved/);
    });

    it("passes when the pinned sha matches", () => {
      expect(copilotReviewVerdict({ reviews: [review(HEAD)], head: HEAD, expectedHead: HEAD }).ok).toBe(true);
    });
  });

  describe("update-branch waiver", () => {
    const merge = { headParents: ["prev", "mainTip"], mergesOnlyBase: true };

    it("waives a head that only merges main, when its first parent was reviewed", () => {
      const v = copilotReviewVerdict({ reviews: [review("prev")], head: HEAD, ...merge });
      expect(v.ok).toBe(true);
      expect(v.waived).toBe(true);
    });

    it("does not waive a normal one-parent commit", () => {
      expect(copilotReviewVerdict({ reviews: [review("prev")], head: HEAD, headParents: ["prev"], mergesOnlyBase: true }).ok).toBe(false);
    });

    it("does not waive a merge whose first parent Copilot never reviewed", () => {
      expect(copilotReviewVerdict({ reviews: [review("other")], head: HEAD, ...merge }).ok).toBe(false);
    });

    it("does not waive a merge of some other branch (second parent not on main)", () => {
      expect(copilotReviewVerdict({
        reviews: [review("prev")], head: HEAD, headParents: ["prev", "feature"], mergesOnlyBase: false,
      }).ok).toBe(false);
    });

    it("does not waive when mergesOnlyBase is not stated", () => {
      expect(copilotReviewVerdict({ reviews: [review("prev")], head: HEAD, headParents: ["prev", "mainTip"] }).ok).toBe(false);
    });

    it("does not waive when the first parent's review was dismissed", () => {
      expect(copilotReviewVerdict({ reviews: [review("prev", COPILOT, "DISMISSED")], head: HEAD, ...merge }).ok).toBe(false);
    });
  });
  describe("owner waiver", () => {
    const waive = { reason: "Copilot has no credits", sha: HEAD, admin: true };
    const verdict = (extra = {}) => copilotReviewVerdict({ reviews: [], head: HEAD, expectedHead: HEAD, waive, ...extra });

    it("passes for the sha it was given, and says so", () => {
      const v = verdict();
      expect(v.ok).toBe(true);
      expect(v.ownerWaived).toBe(true);
      expect(v.reason).toMatch(/Copilot has no credits/);
      expect(v.reason).toMatch(new RegExp(HEAD));
    });

    it("refuses after a later push", () => {
      const v = copilotReviewVerdict({ reviews: [], head: "later", expectedHead: HEAD, waive });
      expect(v.ok).toBe(false);
      expect(v.moved).toBe(true);
    });

    it("refuses when the waiver names another sha than the head", () => {
      const v = verdict({ waive: { ...waive, sha: "other" } });
      expect(v.ok).toBe(false);
      expect(v.reason).toMatch(/other/);
    });

    it("refuses an empty or blank reason", () => {
      for (const reason of ["", "   ", undefined]) expect(verdict({ waive: { ...waive, reason } }).ok).toBe(false);
    });

    it("refuses unless the user is an admin", () => {
      for (const admin of [false, undefined]) {
        const v = verdict({ waive: { ...waive, admin } });
        expect(v.ok).toBe(false);
        expect(v.reason).toMatch(/admin/);
      }
    });

    it("marks a refused waiver, so finish stops at once instead of polling", () => {
      for (const w of [{ ...waive, reason: "" }, { ...waive, admin: false }, { ...waive, sha: "other" }]) expect(verdict({ waive: w }).waiverRefused).toBe(true);
    });

    it("is not owner-waived when Copilot already reviewed the head", () => {
      const v = verdict({ reviews: [review(HEAD)] });
      expect(v.ok).toBe(true);
      expect(v.ownerWaived === undefined).toBe(true);
    });
  });

  describe("fix-only since the reviewed head", () => {
    const FIX = "fix: address PR review suggestions";
    const commit = (sha, subject = FIX, extra = {}) => ({ sha, subject, parents: ["p"], mergesOnlyBase: false, ...extra });
    const range = (commits, files = ["a.mjs"]) => () => ({ commits, files });
    const verdict = (rangeSince, reviews = [review("R1")]) => copilotReviewVerdict({ reviews, head: HEAD, rangeSince });

    it("passes with only fix commits, listing the count and files", () => {
      const v = verdict(range([commit("c2"), commit("c1")], ["a.mjs", "b.md"]));
      expect(v.ok).toBe(true);
      expect(v.fixOnly).toBe(true);
      expect(v.reviewed).toBe("R1");
      expect(v.reason).toMatch(/2 commits/);
      expect(v.reason).toMatch(/a\.mjs, b\.md/);
    });

    it("passes an update-branch merge inside the range", () => {
      const merge = commit("m", "Merge branch 'main'", { parents: ["c1", "t"], mergesOnlyBase: true });
      expect(verdict(range([merge, commit("c1")])).ok).toBe(true);
    });

    it("refuses a non-fix commit in the range", () => {
      const v = verdict(range([commit("c2", "feat: sneak in more"), commit("c1")]));
      expect(v.ok).toBe(false);
      expect(v.reason).toMatch(/c2/);
    });

    it("refuses a fix-subject merge that is not an update-branch merge", () => {
      expect(verdict(range([commit("m", FIX, { parents: ["c1", "x"] })])).ok).toBe(false);
    });

    it("refuses a subject that only starts like the fix subject", () => {
      expect(verdict(range([commit("c1", `${FIX} and more`)])).ok).toBe(false);
    });

    it("refuses an empty range, which says nothing", () => {
      expect(verdict(range([])).ok).toBe(false);
    });

    it("fails closed when the reviewed commit is not an ancestor", () => {
      expect(verdict(() => null).ok).toBe(false);
    });

    it("fails closed when git fails", () => {
      expect(verdict(() => { throw new Error("git: bad object"); }).ok).toBe(false);
    });

    it("stops at a failed lookup even when a later review would qualify", () => {
      const v = verdict((r) => {
        if (r === "R1") throw new Error("git: bad object");
        return { commits: [commit("c1")], files: ["a"] };
      }, [review("R1"), review("R2")]);
      expect(v.ok).toBe(false);
    });

    it("ignores dismissed and non-Copilot reviews as the reviewed commit", () => {
      const asked = [];
      const v = verdict((r) => { asked.push(r); return null; }, [review("R1", COPILOT, "DISMISSED"), review("R2", "someone")]);
      expect(v.ok).toBe(false);
      expect(asked).toEqual([]);
    });

    it("passes when any standing reviewed commit qualifies", () => {
      const v = verdict((r) => (r === "R2" ? { commits: [commit("c1")], files: ["a"] } : null), [review("R1"), review("R2")]);
      expect(v.ok).toBe(true);
      expect(v.reviewed).toBe("R2");
    });

    it("still refuses on a pinned head that moved", () => {
      const v = copilotReviewVerdict({ reviews: [review("R1")], head: HEAD, expectedHead: "x", rangeSince: range([commit("c1")]) });
      expect(v.ok).toBe(false);
      expect(v.moved).toBe(true);
    });
  });

  describe("never requested vs still running", () => {
    const at = (time) => `2026-12-05T${time}Z`;
    const ev = (event, time, extra = {}) => ({ event, created_at: at(time), ...extra });
    const copilotReq = { requested_reviewer: { login: "Copilot" } };
    const request = (time, extra = copilotReq) => ev("review_requested", time, extra);
    const reviewedAt = (commit_id, time, state) => ({ ...review(commit_id, COPILOT, state), submitted_at: at(time) });
    const pushed = (time, extra = {}) => ({ after: HEAD, timestamp: at(time), ...extra });
    const copilotRun = (time, extra = {}) => ({ head_sha: HEAD, event: "dynamic", path: "dynamic/agents/copilot-pull-request-reviewer", pull_requests: [{ number: 7 }], created_at: at(time), status: "completed", conclusion: "success", ...extra });
    const verdict = (input) => copilotReviewVerdict({ reviews: [], head: HEAD, pr: 7, timeline: [], runs: [], pushes: [pushed("10:20:00")], ...input });

    const neverRequested = (v) => {
      expect(v.ok).toBe(false);
      expect(v.requested).toBe(false);
      expect(v.reason).toMatch(/never requested/i);
    };
    const stillRunning = (v) => {
      expect(v.ok).toBe(false);
      expect(v.requested).toBe(true);
      expect(v.reason).toMatch(/requested.*not yet/i);
    };
    const indeterminate = (v) => {
      expect(v.ok).toBe(false);
      expect(v.requested === undefined).toBe(true);
      expect(v.reason).toMatch(/cannot tell/i);
      expect(/never requested/i.test(v.reason)).toBe(false);
    };

    // adu-factory#59: B committed 10:00, A requested 10:05 and reviewed 10:10, B pushed 10:20.
    it("says never requested when the only request was answered by a review of the previous head", () => {
      neverRequested(verdict({ reviews: [reviewedAt("headA", "10:10:00")], timeline: [request("10:05:00")] }));
    });

    it("cannot tell when an unanswered request precedes the head's push", () => {
      indeterminate(verdict({ timeline: [request("10:05:00")] }));
    });

    it("cannot tell when no push record dates the head", () => {
      for (const pushes of [undefined, [], [pushed("10:00:00", { after: "headA" })]]) {
        indeterminate(verdict({ pushes, timeline: [request("10:25:00")] }));
      }
    });

    // A run shows the head had arrived by then, not when, and can belong to another PR.
    it("does not date the head by a workflow run", () => {
      const runs = [{ head_sha: HEAD, head_branch: "feat/x", event: "pull_request", created_at: at("10:00:00") }];
      indeterminate(verdict({ pushes: [], runs, timeline: [request("10:05:00")] }));
    });

    it("cannot tell when a request and the push share a second", () => {
      indeterminate(verdict({ timeline: [request("10:20:00")] }));
    });

    it("cannot tell when the previous head's review and the push share a second", () => {
      indeterminate(verdict({ reviews: [reviewedAt("headA", "10:20:00")], timeline: [request("10:05:00")] }));
    });

    it("dates a head pushed again by its latest push", () => {
      const pushes = [pushed("10:20:00"), pushed("10:00:00")];
      indeterminate(verdict({ pushes, timeline: [request("10:15:00")] }));
      stillRunning(verdict({ pushes, timeline: [request("10:25:00")] }));
    });

    it("keeps a request made after the push open when the previous head's review lands next", () => {
      stillRunning(verdict({ reviews: [reviewedAt("headA", "10:22:00")], timeline: [request("10:21:00")] }));
    });

    it("says never requested with an empty timeline and no reviews", () => {
      neverRequested(verdict({}));
    });

    it("reports still running when a request follows the head's push", () => {
      stillRunning(verdict({ timeline: [request("10:25:00")] }));
    });

    it("reports still running when Copilot has a run for this head, though nothing dates the head", () => {
      stillRunning(verdict({ pushes: [], runs: [copilotRun("10:20:10")], timeline: [request("10:20:00")] }));
    });

    it("ignores a Copilot run for another sha", () => {
      neverRequested(verdict({ runs: [copilotRun("10:20:10", { head_sha: "headA" })] }));
    });

    // The event names no sha, and can be logged late for the previous head.
    it("cannot tell from copilot_work_started alone", () => {
      indeterminate(verdict({ timeline: [ev("copilot_work_started", "10:24:00")] }));
    });

    it("keeps a request for this head open when the previous head's review lands after it", () => {
      stillRunning(verdict({ reviews: [reviewedAt("headA", "10:30:00")], timeline: [request("10:25:00")] }));
    });

    it("cannot tell whose request a review answered if it landed after this head arrived", () => {
      indeterminate(verdict({ reviews: [reviewedAt("headA", "10:30:00")], timeline: [request("10:19:55")] }));
    });

    it("cannot tell whose request a review answered if nothing dates the head", () => {
      indeterminate(verdict({ pushes: [], reviews: [reviewedAt("headA", "10:10:00")], timeline: [request("10:05:00")] }));
    });

    it("does not say never requested when the workflow runs are unknown", () => {
      indeterminate(verdict({ runs: undefined }));
    });

    it("ignores a human reviewer request", () => {
      neverRequested(verdict({ timeline: [request("10:25:00", { requested_reviewer: { login: "octocat" } })] }));
    });

    it("ignores a team reviewer request", () => {
      neverRequested(verdict({ timeline: [request("10:25:00", { requested_team: { slug: "core" } })] }));
    });

    it("says never requested when the head review was dismissed and nothing follows it", () => {
      neverRequested(verdict({
        reviews: [reviewedAt(HEAD, "10:40:00", "DISMISSED")],
        runs: [copilotRun("10:23:00")],
        timeline: [request("10:23:00"), ev("copilot_work_started", "10:24:00")],
      }));
    });

    it("reports still running when a re-request follows the dismissed head review", () => {
      stillRunning(verdict({ reviews: [reviewedAt(HEAD, "10:40:00", "DISMISSED")], timeline: [request("10:50:00")] }));
    });

    const failed = { status: "completed", conclusion: "startup_failure", updated_at: at("10:26:00") };

    it("stops waiting when Copilot's run for this head failed, naming the conclusion", () => {
      const v = verdict({ runs: [copilotRun("10:25:00", failed)], timeline: [request("10:24:50")] });
      expect(v.requested).toBe(false);
      expect(v.reason).toMatch(/startup_failure/);
      expect(/never requested/i.test(v.reason)).toBe(false);
    });

    it("reports still running when a re-request follows a failed Copilot run", () => {
      stillRunning(verdict({ runs: [copilotRun("10:25:00", failed)], timeline: [request("10:30:00")] }));
    });

    // Timestamps have one-second resolution, so a tie does not say which came first.
    it("cannot tell when a request and the failed run share a second", () => {
      indeterminate(verdict({ runs: [copilotRun("10:25:00", failed)], timeline: [request("10:26:00")] }));
    });

    it("cannot tell when a request and the dismissed head review share a second", () => {
      indeterminate(verdict({ reviews: [reviewedAt(HEAD, "10:40:00", "DISMISSED")], timeline: [request("10:40:00")] }));
    });

    // Two PRs can share a head sha, and the runs lookup is repository-wide.
    const otherPr = { pull_requests: [{ number: 8 }] };

    it("ignores a Copilot run of another PR on the same sha", () => {
      neverRequested(verdict({ runs: [copilotRun("10:23:00", otherPr)] }));
    });

    it("does not let another PR's failed run answer this PR's request", () => {
      stillRunning(verdict({ runs: [copilotRun("10:25:00", { ...failed, ...otherPr })], timeline: [request("10:25:00")] }));
    });

    it("cannot tell from a live Copilot run that names no single PR", () => {
      for (const pull_requests of [undefined, [], [{ number: 7 }, { number: 8 }]]) {
        indeterminate(verdict({ runs: [copilotRun("10:23:00", { pull_requests })] }));
      }
    });

    it("stops waiting when the failed run logged that work had started", () => {
      const v = verdict({ runs: [copilotRun("10:25:00", failed)], timeline: [request("10:24:50"), ev("copilot_work_started", "10:25:20")] });
      expect(v.requested).toBe(false);
      expect(v.reason).toMatch(/startup_failure/);
    });

    // The new run may not be listed yet, so the old one's failure does not answer the re-request.
    it("cannot tell about a re-request made before the failed run finished", () => {
      for (const time of ["10:25:00", "10:25:30"]) {
        indeterminate(verdict({ runs: [copilotRun("10:25:00", failed)], timeline: [request(time)] }));
      }
    });

    it("cannot tell when a Copilot run starts in the same second as the dismissed head review", () => {
      indeterminate(verdict({
        reviews: [reviewedAt(HEAD, "10:40:00", "DISMISSED")],
        runs: [copilotRun("10:40:00", { status: "in_progress" })],
      }));
    });

    it("cannot tell about a run still active when an overlapping run's review was dismissed", () => {
      for (const status of ["queued", "in_progress"]) {
        indeterminate(verdict({
          reviews: [reviewedAt(HEAD, "10:40:00", "DISMISSED")],
          runs: [copilotRun("10:35:00", { status, conclusion: null })],
        }));
      }
    });

    it("cannot tell about a re-request made while the failed run was still queued", () => {
      indeterminate(verdict({
        runs: [copilotRun("10:25:00", { ...failed, run_started_at: at("10:25:40") })],
        timeline: [request("10:25:30")],
      }));
    });

    it("sees a re-run, which keeps the original created_at", () => {
      stillRunning(verdict({
        reviews: [reviewedAt(HEAD, "10:40:00", "DISMISSED")],
        runs: [copilotRun("10:23:00", { status: "in_progress", run_started_at: at("10:50:00") })],
      }));
    });

    it("falls back to the plain reason when the timeline is unknown", () => {
      const v = copilotReviewVerdict({ reviews: [review("old1")], head: HEAD });
      expect(v.requested === undefined).toBe(true);
      expect(v.reason).toMatch(/older/);
    });

    it("never overrides a pass", () => {
      expect(verdict({ reviews: [review(HEAD)] }).ok).toBe(true);
    });
  });
});

describe("localReviewVerdict", () => {
  const BEFORE_MERGE = "before-the-base-merge";
  const waive = { reason: "no credits", sha: HEAD, admin: true };

  it("passes a head with its own review on record, and says which head", () => {
    const v = localReviewVerdict({ head: HEAD, reviewed: HEAD });
    expect(v.ok).toBe(true);
    expect(v.localReview).toBe(true);
    expect(v.head).toBe(HEAD);
    expect(v.reason).toBe(`a local review is on record for ${HEAD}`);
  });

  it("names the commit that was reviewed when the head only merges the base into it", () => {
    const v = localReviewVerdict({ head: HEAD, reviewed: BEFORE_MERGE });
    expect(v.ok).toBe(true);
    expect(v.reviewed).toBe(BEFORE_MERGE);
    expect(v.reason).toBe(`${HEAD} only merges the base; a local review is on record for ${BEFORE_MERGE}`);
  });

  it("refuses a head that moved since it was cleared", () => {
    const v = localReviewVerdict({ head: HEAD, reviewed: HEAD, expectedHead: "other" });
    expect(v.ok).toBe(false);
    expect(v.moved).toBe(true);
  });

  it("refuses without a head sha", () => {
    expect(localReviewVerdict({ head: "", reviewed: HEAD }).ok).toBe(false);
  });

  it.each([null, undefined])("refuses a head with no review on record (%s)", (reviewed) => {
    const v = localReviewVerdict({ head: HEAD, reviewed });
    expect(v.ok).toBe(false);
    expect(v.unrecorded).toBe(true);
    expect(v.reason).toContain(HEAD);
  });

  it("an admin's waiver passes an unrecorded head, and is not reported as a review", () => {
    const v = localReviewVerdict({ head: HEAD, waive });
    expect(v.ok).toBe(true);
    expect(v.ownerWaived).toBe(true);
    expect(v.localReview).toBe(undefined);
  });

  it.each([
    { name: "a blank reason", over: { reason: " " } },
    { name: "a user who is no admin", over: { admin: false } },
    { name: "another sha", over: { sha: "other" } },
  ])("refuses a waiver with $name, and the head still needs its review", ({ over }) => {
    const v = localReviewVerdict({ head: HEAD, waive: { ...waive, ...over } });
    expect(v.ok).toBe(false);
    expect(v.waiverRefused).toBe(true);
    expect(v.unrecorded).toBe(true);
  });

  it("refuses a waiver for another sha on a covered head too, and says none is needed", () => {
    const v = localReviewVerdict({ head: HEAD, reviewed: BEFORE_MERGE, waive: { ...waive, sha: BEFORE_MERGE } });
    expect(v.waiverRefused).toBe(true);
    expect(v.unrecorded).toBe(undefined);
    expect(v.reason).toMatch(/needs no waiver/);
  });

  it("a covered head passes as reviewed, not as waived", () => {
    const v = localReviewVerdict({ head: HEAD, reviewed: HEAD, waive });
    expect(v.localReview).toBe(true);
    expect(v.ownerWaived).toBe(undefined);
  });
});
