// Phase 1 stub agents. They write canned verdicts so the spine can be proven
// without a model in the loop. Real prompts arrive in Phase 2.
import type { Job, Risk, Verdict } from "./schemas.ts";

export interface StubVerdict {
  verdict: Verdict;
  risk?: Risk;
}

export function stubVerdict(agent: string, _job: Job): StubVerdict {
  if (agent === "intake") return { verdict: "PROCEED", risk: "low" };
  // Auto-merge is off in Phase 1: the approver always hands the PR to a human.
  if (agent === "approver") return { verdict: "ESCALATE" };
  if (agent.startsWith("reviewer-")) return { verdict: "APPROVE" };
  throw new Error(`no stub for agent "${agent}"`);
}
