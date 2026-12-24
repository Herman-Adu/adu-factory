// Plans the chain's half of an install and does it, as bin/install does with more around it.
import { applyChain, planChain, type ChainPlan } from "../src/chain.ts";

export function installChain(template: string, target: string, ...rest: [Parameters<typeof planChain>[2], Parameters<typeof planChain>[3], Parameters<typeof planChain>[4]?]): ChainPlan {
  const plan = planChain(template, target, ...rest);
  if (plan.problems.length > 0) throw new Error(plan.problems.join("\n"));
  applyChain(target, plan);
  return plan;
}
