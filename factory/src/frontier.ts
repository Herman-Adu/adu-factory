// The frontier: which tickets may start. Computed from merged PRs, never from
// GitHub's blocked-by summary (it lags a fresh edge by ~20s) and never from a
// blocker merely being closed (closed is not merged).
import { issueOfBranch } from "./conventions.ts";

export interface Blocker {
  number: number;
  state: "open" | "closed";
}
export interface MergedPr {
  number: number;
  headRef: string;
}

export type BlockerStatus =
  | { blocker: number; status: "merged"; pr: number }
  | { blocker: number; status: "open" }
  // Closed, but no merged PR whose branch is <type>/<blocker>-<slug>. Reported, never guessed.
  | { blocker: number; status: "unmatched" };

export function classifyBlockers(blockers: Blocker[], mergedPrs: MergedPr[]): BlockerStatus[] {
  return blockers.map((b): BlockerStatus => {
    if (b.state === "open") return { blocker: b.number, status: "open" };
    const pr = mergedPrs.find((p) => issueOfBranch(p.headRef) === b.number);
    return pr ? { blocker: b.number, status: "merged", pr: pr.number } : { blocker: b.number, status: "unmatched" };
  });
}

export const isUnblocked = (statuses: BlockerStatus[]) => statuses.every((s) => s.status === "merged");
