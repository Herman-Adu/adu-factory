import { describe, expect, it } from "../test-kit.mjs";

import { COPILOT, copilotReviewVerdict } from "./gate.mjs";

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
  describe("never requested vs still running", () => {
    const headDate = "2026-12-05T16:22:49Z";
    const ev = (event, created_at, extra = {}) => ({ event, created_at, ...extra });
    const copilotReq = { requested_reviewer: { login: "Copilot" } };
    const base = { reviews: [review("old1")], head: HEAD, headDate };

    it("says never requested when no request event follows the head commit", () => {
      const v = copilotReviewVerdict({ ...base, timeline: [ev("review_requested", "2026-12-05T16:09:41Z", copilotReq)] });
      expect(v.ok).toBe(false);
      expect(v.requested).toBe(false);
      expect(v.reason).toMatch(/never requested/i);
    });

    it("says never requested with an empty timeline and no reviews", () => {
      const v = copilotReviewVerdict({ reviews: [], head: HEAD, headDate, timeline: [] });
      expect(v.requested).toBe(false);
      expect(v.reason).toMatch(/never requested/i);
    });

    it("reports still running when a review was requested after the head commit", () => {
      const v = copilotReviewVerdict({ ...base, timeline: [ev("review_requested", "2026-12-05T16:23:00Z", copilotReq)] });
      expect(v.ok).toBe(false);
      expect(v.requested).toBe(true);
      expect(v.reason).toMatch(/requested.*not yet/i);
    });

    it("ignores a human reviewer request after the head commit", () => {
      const v = copilotReviewVerdict({ ...base, timeline: [ev("review_requested", "2026-12-05T16:23:00Z", { requested_reviewer: { login: "octocat" } })] });
      expect(v.requested).toBe(false);
    });

    it("ignores a team reviewer request after the head commit", () => {
      const v = copilotReviewVerdict({ ...base, timeline: [ev("review_requested", "2026-12-05T16:23:00Z", { requested_team: { slug: "core" } })] });
      expect(v.requested).toBe(false);
    });

    it("says never requested when the head review was dismissed and no request follows it", () => {
      const dismissed = { ...review(HEAD, COPILOT, "DISMISSED"), submitted_at: "2026-12-05T16:40:00Z" };
      const v = copilotReviewVerdict({ reviews: [dismissed], head: HEAD, headDate, timeline: [ev("review_requested", "2026-12-05T16:23:00Z", copilotReq), ev("copilot_work_started", "2026-12-05T16:24:00Z")] });
      expect(v.ok).toBe(false);
      expect(v.requested).toBe(false);
    });

    it("reports still running when a re-request follows the dismissed head review", () => {
      const dismissed = { ...review(HEAD, COPILOT, "DISMISSED"), submitted_at: "2026-12-05T16:40:00Z" };
      const v = copilotReviewVerdict({ reviews: [dismissed], head: HEAD, headDate, timeline: [ev("review_requested", "2026-12-05T16:50:00Z", copilotReq)] });
      expect(v.requested).toBe(true);
    });

    it("counts copilot_work_started as a request", () => {
      const v = copilotReviewVerdict({ ...base, timeline: [ev("copilot_work_started", "2026-12-05T16:24:00Z")] });
      expect(v.requested).toBe(true);
    });

    it("falls back to the plain reason when the timeline is unknown", () => {
      const v = copilotReviewVerdict(base);
      expect(v.requested === undefined).toBe(true);
      expect(v.reason).toMatch(/older/);
    });

    it("never overrides a pass", () => {
      expect(copilotReviewVerdict({ reviews: [review(HEAD)], head: HEAD, headDate, timeline: [] }).ok).toBe(true);
    });
  });
});
