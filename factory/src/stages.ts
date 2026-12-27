// The stage machine. Pure: no I/O, so every rule is unit-testable.
//
//   queued -> intake -> build -> gate -> review -> approve -> merging -> merged
//
// Only this module decides what a legal move is. Agents ask the orchestrator,
// the orchestrator calls bin/job, bin/job calls transition().
import { buildRefusal, type BuildFacts } from "./build.ts";
import { route } from "./route.ts";
import type { Config, GateResult, Job, JobConfig, Risk, Stage, Verdict } from "./schemas.ts";

export class IllegalMove extends Error {
  constructor(from: Stage, to: Stage, why: string) {
    super(`illegal move ${from} -> ${to}: ${why}`);
    this.name = "IllegalMove";
  }
}

const EDGES: Record<Stage, Stage[]> = {
  queued: ["intake"],
  intake: ["build", "needs-info", "rejected"],
  build: ["gate", "needs-human"],
  gate: ["review", "build", "needs-human", "merging"],
  review: ["approve", "build", "needs-human"],
  approve: ["merging", "merged", "needs-human"],
  merging: ["merged", "gate", "needs-human"],
  merged: [],
  "needs-info": ["intake", "rejected"],
  "needs-human": ["build", "merged", "rejected"],
  rejected: [],
};

export const isTerminal = (s: Stage) => EDGES[s].length === 0;

/** Stages where the job waits for a person, not for work: they hold no concurrency slot. */
export const PARKED: readonly Stage[] = ["needs-info", "needs-human"];

/** The latest verdict this agent gave in the given round (default: the current one). */
export function verdictOf(job: Job, agent: string, round = job.round): Verdict | null {
  const mine = job.verdicts.filter((v) => v.agent === agent && v.round === round);
  return mine.at(-1)?.verdict ?? null;
}

/** The approver has approved this round: what `job merge` acts on, or what a person merges by hand. */
export const isApproved = (job: Job): boolean => verdictOf(job, "approver") === "APPROVE";

const gatePassed = (g: GateResult | null, job: Job, phase: GateResult["phase"]) =>
  g !== null && g.passed && g.round === job.round && g.phase === phase;

const gateFailed = (g: GateResult | null, job: Job) => g !== null && !g.passed && g.round === job.round;

/** Things only the outside world can know. The caller observes them; this module never does. */
export interface Facts {
  /** The job's PR is merged on the git host (a human merged it: auto-merge is off). */
  prMerged?: boolean;
  /** When the host merged the PR (ISO 8601). The `merged` entry and `finishedAt` take it instead of the caller's clock. */
  mergedAt?: string;
  /** What the builder left behind: its report, the pushed branch, the draft PR, the tree. Needed for build -> gate. */
  build?: BuildFacts;
  /** Why a person ended the job. Required for needs-info/needs-human -> rejected; kept in the history entry. */
  reason?: string;
}

/** Why the factory does not merge, for a config whose `autoMerge` is off: it was set so, or no check is marked as the tests. */
export const autoMergeOff = (config: Config & Partial<JobConfig>): string => config.autoMergeProblem ?? "autoMerge is off";

/** Returns why the move is refused, or null when it is legal. */
export function refusal(job: Job, to: Stage, config: Config & Partial<JobConfig>, facts: Facts = {}): string | null {
  const from = job.stage;
  if (!EDGES[from].includes(to)) {
    return `no such edge (allowed from ${from}: ${EDGES[from].join(", ") || "none, it is terminal"})`;
  }
  // Attempts used in the current budget; a human resume starts a new one.
  const attempt = job.round - job.budgetStart + 1;
  const budgetLeft = attempt < config.maxRounds;

  switch (`${from}>${to}`) {
    case "intake>build":
      if (verdictOf(job, "intake") !== "PROCEED") return "intake has not given PROCEED";
      if (job.risk === null) return "intake PROCEED must set a risk";
      return null;
    case "intake>needs-info":
      return verdictOf(job, "intake") === "NEEDS-INFO" ? null : "intake has not given NEEDS-INFO";
    case "intake>rejected":
      return verdictOf(job, "intake") === "REJECT" ? null : "intake has not given REJECT";

    case "build>gate":
      // The builder reports for this round, and the world agrees with it. The gate judges the code.
      if (verdictOf(job, "builder") !== "PROCEED") return "the builder has not reported READY for this round";
      return facts.build ? buildRefusal(facts.build) : "the build was not observed (no branch, PR or tree facts)";
    case "build>needs-human":
      // BLOCKED is recorded as ESCALATE, the same word the approver uses for "a person must decide".
      return verdictOf(job, "builder") === "ESCALATE" ? null : "the builder has not reported BLOCKED";

    case "gate>review":
      return gatePassed(job.gate, job, "pre-review") ? null : "review requires a passing gate for this round";
    case "gate>build":
      if (!gateFailed(job.gate, job)) return "the gate has not failed this round";
      return budgetLeft ? null : `attempt ${attempt} is the last (maxRounds ${config.maxRounds}); this goes to needs-human`;
    case "gate>needs-human":
      if (!gateFailed(job.gate, job)) return "the gate has not failed this round";
      return budgetLeft ? `attempt ${attempt} of ${config.maxRounds}: send it back to build` : null;
    case "gate>merging":
      // The return leg of merging>gate: it must not be a way round the approvals.
      if (verdictOf(job, "approver") !== "APPROVE") return "merge requires the approver's APPROVE";
      if (!config.autoMerge) return `${autoMergeOff(config)}: a human merges the PR`;
      return gatePassed(job.gate, job, "pre-merge") ? null : "merging requires a passing pre-merge gate";

    case "review>approve":
    case "review>build":
    case "review>needs-human": {
      if (job.risk === null) return "job has no risk";
      const reviewers = route(job.surface, job.risk as Risk, config).reviewers;
      const given = reviewers.map((r) => verdictOf(job, r));
      if (given.includes(null)) {
        return `waiting for ${reviewers.filter((_, i) => given[i] === null).join(", ")}`;
      }
      // Approval is explicit: absence of CHANGES is not enough. REJECT or ESCALATE
      // from a reviewer is not something a rebuild answers, so it goes to a human.
      const changes = given.includes("CHANGES");
      const unfit = given.filter((v) => v !== "APPROVE" && v !== "CHANGES");
      if (to === "approve") {
        if (changes) return "a reviewer asked for CHANGES";
        return unfit.length > 0 ? `every routed reviewer must APPROVE (got ${unfit.join(", ")})` : null;
      }
      if (!changes && unfit.length === 0) return "every reviewer approved; this goes to approve";
      if (to === "build") {
        if (unfit.length > 0) return `a reviewer gave ${unfit.join(", ")}; this goes to needs-human`;
        return budgetLeft ? null : `attempt ${attempt} is the last; this goes to needs-human`;
      }
      if (unfit.length > 0) return null;
      return budgetLeft ? `attempt ${attempt} of ${config.maxRounds}: send it back to build` : null;
    }

    case "approve>merging":
      if (verdictOf(job, "approver") !== "APPROVE") return "merge requires the approver's APPROVE";
      if (!config.autoMerge) return `${autoMergeOff(config)}: a human merges the PR`;
      return null;
    case "approve>merged":
      // autoMerge is off: a person merged the PR the approver approved. The host is the only witness.
      if (verdictOf(job, "approver") !== "APPROVE") return "merged from approve requires the approver's APPROVE";
      return facts.prMerged ? null : "the PR is not merged on the git host";
    case "approve>needs-human":
      return verdictOf(job, "approver") === "ESCALATE" ? null : "the approver has not ESCALATEd";

    case "merging>merged":
      if (!facts.prMerged) return "the PR is not merged on the git host";
      return gatePassed(job.gate, job, "pre-merge") ? null : "merged requires a passing pre-merge gate";
    case "needs-info>rejected":
    case "needs-human>rejected":
      return (facts.reason ?? "").trim() === "" ? "a reason is required" : null;
    case "needs-human>merged":
      return facts.prMerged ? null : "the PR is not merged on the git host";
    case "merging>gate":
    case "merging>needs-human":
    case "needs-human>build":
    case "needs-info>intake":
    case "queued>intake":
      return null;
  }
  return `no rule for ${from} -> ${to}`;
}

export function transition(job: Job, to: Stage, config: Config & Partial<JobConfig>, by: string, now: Date, facts: Facts = {}): Job {
  const why = refusal(job, to, config, facts);
  if (why !== null) throw new IllegalMove(job.stage, to, why);

  // The host knows when the PR merged; our clock only knows when we looked.
  const at = to === "merged" && facts.mergedAt !== undefined ? facts.mergedAt : now.toISOString();
  const backToBuild = to === "build" && job.stage !== "intake";
  const done = to === "merged" || to === "rejected";
  return {
    ...job,
    stage: to,
    round: backToBuild ? job.round + 1 : job.round,
    // A human resuming a job is new information: the builder gets a fresh budget.
    budgetStart: job.stage === "needs-human" && to === "build" ? job.round + 1 : job.budgetStart,
    gate: to === "build" ? null : job.gate,
    history: [...job.history, { stage: to, at, by, ...(facts.reason === undefined ? {} : { reason: facts.reason }) }],
    timings: { ...job.timings, updatedAt: at, finishedAt: done ? at : job.timings.finishedAt },
  };
}

export function recordVerdict(job: Job, agent: string, verdict: Verdict, now: Date, risk?: Risk, costUsd?: number): Job {
  const at = now.toISOString();
  return {
    ...job,
    risk: risk ?? job.risk,
    verdicts: [...job.verdicts, { agent, round: job.round, verdict, at, ...(costUsd === undefined ? {} : { costUsd }) }],
    timings: { ...job.timings, updatedAt: at },
  };
}

export function recordGate(job: Job, gate: GateResult, now: Date): Job {
  // The pre-merge gate runs in `merging`: another job may have merged since the last pass, so it is run again there.
  const ok = job.stage === "gate" || (job.stage === "merging" && gate.phase === "pre-merge");
  if (!ok) {
    throw new IllegalMove(job.stage, job.stage, "a gate result can only be recorded in the gate stage, or a pre-merge one in merging");
  }
  return { ...job, gate, timings: { ...job.timings, updatedAt: now.toISOString() } };
}

/**
 * The human-only way back from `rejected`. Deliberately not an edge in EDGES:
 * `rejected` stays terminal for the stage machine, and only bin/job's `reopen`
 * calls this. History and every earlier verdict are kept; the next intake
 * verdict supersedes the old one (it is recorded in a new round).
 */
export function reopen(job: Job, reason: string, by: string, now: Date): Job {
  if (job.stage !== "rejected") {
    throw new IllegalMove(job.stage, "intake", `only a rejected job can be reopened, this one is ${job.stage}`);
  }
  if (reason.trim() === "") throw new IllegalMove(job.stage, "intake", "a reason is required");
  if (by.trim() === "") throw new IllegalMove(job.stage, "intake", "who is reopening it (by) is required");
  const at = now.toISOString();
  return {
    ...job,
    stage: "intake",
    // A new round: the old REJECT belongs to the last one, so it cannot rubber-stamp
    // `intake>rejected` again before intake has actually run. Verdicts stay in the list.
    round: job.round + 1,
    budgetStart: job.round + 1,
    // The rejected round's risk is not the new intake's: clear it so intake PROCEED must classify.
    risk: null,
    history: [...job.history, { stage: "intake", at, by, reason }],
    timings: { ...job.timings, updatedAt: at, finishedAt: null },
  };
}
