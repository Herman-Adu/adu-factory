import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { reportLine } from "../src/report.ts";
import type { Job } from "../src/schemas.ts";

const at = "2026-12-18T10:00:00.000Z";
const job = (over: Partial<Job>): Job =>
  ({ schemaVersion: 5, issue: 76, stage: "build", round: 1, surfaces: ["web"], routes: [], risk: "low", pr: null, history: [{ stage: "queued", at, by: "x" }], verdicts: [], ...over }) as unknown as Job;

describe("reportLine", () => {
  it("reports the intake verdict and risk with the stage the job is now in", () => {
    const j = job({ verdicts: [{ agent: "intake", round: 1, verdict: "PROCEED", at }] });
    assert.equal(reportLine(j), "issue-76 intake: PROCEED (risk low) -> build");
  });
  it("reports a non-PROCEED verdict as it is, never as a pass", () => {
    const j = job({ stage: "needs-human", verdicts: [{ agent: "builder", round: 1, verdict: "ESCALATE", at }] });
    assert.equal(reportLine(j), "issue-76 builder: ESCALATE -> needs-human");
  });
  it("puts every reviewer of the latest run on the line", () => {
    const j = job({
      stage: "approve",
      verdicts: [
        { agent: "builder", round: 1, verdict: "PROCEED", at },
        { agent: "security", round: 1, verdict: "APPROVE", at },
        { agent: "quality", round: 1, verdict: "CHANGES", at },
      ],
    });
    assert.equal(reportLine(j), "issue-76 review: security APPROVE, quality CHANGES -> approve");
  });
  it("reports a gate failure as FAIL, not as the builder's earlier PROCEED", () => {
    const history = [{ stage: "gate", at, by: "builder" }, { stage: "build", at, by: "orchestrator" }];
    const verdicts = [{ agent: "builder", round: 1, verdict: "PROCEED", at }] as Job["verdicts"];
    assert.equal(reportLine(job({ stage: "build", history, verdicts } as Partial<Job>)), "issue-76 gate: FAIL -> build");
    assert.equal(reportLine(job({ stage: "review", history: [history[0]!, { stage: "review", at, by: "orchestrator" }], verdicts } as Partial<Job>)), "issue-76 gate: PASS -> review");
  });
  it("reports an approver ESCALATE as it is", () => {
    const j = job({ stage: "needs-human", verdicts: [{ agent: "approver", round: 1, verdict: "ESCALATE", at }] });
    assert.equal(reportLine(j), "issue-76 approver: ESCALATE -> needs-human");
  });
  it("reports a merged job from its stage, and a fresh job as having no verdict", () => {
    assert.equal(reportLine(job({ stage: "merged" })), "issue-76 merge: merged -> merged");
    assert.equal(reportLine(job({ stage: "queued" })), "issue-76 no verdict recorded -> queued");
  });
});
