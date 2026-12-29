// The factory's files are a contract: versioned Zod schemas, from day one.
// Anything added later goes in under a schemaVersion bump, except an optional field that existing files load without.
import { z } from "zod";

export const STAGES = [
  "queued", "intake", "build", "gate", "review", "approve", "merging", "merged",
  "needs-info", "needs-human", "rejected",
] as const;
export const Stage = z.enum(STAGES);
export type Stage = z.infer<typeof Stage>;

export const VERDICTS = ["PROCEED", "NEEDS-INFO", "REJECT", "APPROVE", "CHANGES", "ESCALATE"] as const;
export const Verdict = z.enum(VERDICTS);
export type Verdict = z.infer<typeof Verdict>;

export const Risk = z.enum(["low", "medium", "high"]);
export type Risk = z.infer<typeof Risk>;

const Iso = z.iso.datetime();

export const GateResult = z.object({
  round: z.number().int().min(1),
  phase: z.enum(["pre-review", "pre-merge"]),
  passed: z.boolean(),
  at: Iso,
  protectedViolations: z.array(z.string()),
  results: z.array(
    z.object({
      name: z.string(),
      exitCode: z.number().int().nullable(),
      durationMs: z.number().int().min(0),
      timedOut: z.boolean(),
      tail: z.string(),
    }),
  ),
});
export type GateResult = z.infer<typeof GateResult>;

export const JOB_SCHEMA_VERSION = 5;

export const JobSchema = z.object({
  // 3: history entries may carry a `reason` (job reopen). 4: verdict entries may carry `costUsd`, and intake ones `raw` (the saved raw-result file behind them).
  // 5: `surfaces`, a list, replaces the one `surface`, and `routes` records the reviewers of each round.
  // readJob lifts version 2 to 4 files.
  schemaVersion: z.literal(JOB_SCHEMA_VERSION),
  issue: z.number().int().min(1),
  stage: Stage,
  round: z.number().int().min(1),
  // The round at which the current retry budget began. `round` only ever climbs (verdicts
  // and gate results are keyed by it); a human resuming a job restarts the budget here.
  budgetStart: z.number().int().min(1),
  // From the ticket's labels, then whatever the diff added. Allowed values are the project's, set in config.json, so
  // each stays a slug here.
  surfaces: z.array(z.string().regex(/^[a-z][a-z-]*$/)).min(1).refine((s) => new Set(s).size === s.length, "names a surface twice"),
  risk: Risk.nullable(),
  /** The reviewers of each round, chosen when its review run starts (route.ts), and the surfaces its diff added. */
  routes: z.array(z.object({ round: z.number().int().min(1), reviewers: z.array(z.string()), fromDiff: z.array(z.string()) })),
  // Ordered by position (the order the moves were recorded), not by `at`: never sort it. `merged` takes
  // the host's `merged_at` (#144), which can be earlier than the entry before it, and then
  // `timings.updatedAt` moves backwards too. Every other entry's `at` is the factory's own clock.
  history: z.array(z.object({ stage: Stage, at: Iso, by: z.string(), reason: z.string().optional() })).min(1),
  gate: GateResult.nullable(),
  verdicts: z.array(
    z.object({ agent: z.string(), round: z.number().int().min(1), verdict: Verdict, at: Iso, costUsd: z.number().min(0).optional(), raw: z.string().optional() }),
  ),
  pr: z.number().int().min(1).nullable(),
  timings: z.object({ startedAt: Iso, updatedAt: Iso, finishedAt: Iso.nullable() }),
});
export type Job = z.infer<typeof JobSchema>;

export const ChecksSchema = z.object({
  schemaVersion: z.literal(1),
  checks: z
    .array(
      z.object({
        name: z.string().min(1),
        command: z.string().min(1),
        timeoutSeconds: z.number().int().min(1),
        /** A person's statement that this check runs the tests. `autoMerge` needs one such check (auto-merge.ts). Optional, so an existing file keeps loading. */
        runsTests: z.boolean().optional(),
      }),
    )
    .min(1),
});
export type Checks = z.infer<typeof ChecksSchema>;

/** `host:port`, with `*.` or `**.` in front for its subdomains. A bare wildcard, or one for a whole top-level domain, is not a list. */
const Host = z.string().regex(/^(\*\*?\.)?([a-z0-9-]+\.)+[a-z0-9-]*[a-z][a-z0-9-]*:\d{1,5}$/i, 'must be a host with a port, such as "registry.npmjs.org:443"');

/** A file inside the repo, spelled with `/`. */
const RepoFile = z.string().min(1).refine((f) => !/^[/\\]|^[a-z]:|\\/i.test(f) && !f.split("/").includes(".."), "must be a path inside the repo, with forward slashes");

/** Where the branch's code runs (sandbox.ts). */
export const SandboxConfigSchema = z.strictObject({
  /** The Docker Sandboxes template, saved on this machine, with the repo's Node in it. docs/build-agent.md says how to make one. */
  template: z.string().min(1),
  /** Hosts the code may connect to, beside the package registry and, for the builder, Claude. */
  allowHosts: z.array(Host).default([]),
  /** Files git ignores that go in from the main checkout, such as a test `.env`. The branch's code can read them: no real secret. */
  envFiles: z.array(RepoFile).default([]),
  memory: z.string().regex(/^\d+[mg]$/).default("4g"),
});
export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;

export const CONFIG_SCHEMA_VERSION = 2;

export const ConfigSchema = z.object({
  // 2: adds riskFloor.
  schemaVersion: z.literal(CONFIG_SCHEMA_VERSION),
  queueLabel: z.string().min(1),
  /** Labels that mark a job waiting on a person; a rejection takes them off the issue with the queue label. */
  waitingLabels: z.array(z.string().min(1)).default(["needs-info", "needs-human"]),
  concurrency: z.number().int().min(1),
  maxRounds: z.number().int().min(1),
  autoMerge: z.boolean(),
  /** How `job merge` merges through the GitHub API, unless worktree.config.json has a `mergeMethodCommand`. Optional, so an existing config keeps working. */
  mergeMethod: z.enum(["squash", "merge", "rebase"]).default("squash"),
  surfaces: z.array(z.string()).min(1),
  exclusiveSurfaces: z.array(z.string()),
  /** The least risk a surface can have. Intake raises the agent's risk to the highest floor of the job's surfaces, and review to that of a surface the diff adds. */
  riskFloor: z.record(z.string(), Risk),
  /**
   * Which paths belong to a surface, as `protectedPaths` patterns: a job whose diff touches one gets that surface at
   * review, whatever its labels say. Optional, so an existing config keeps working. See docs/reviewers.md.
   */
  surfacePaths: z.record(z.string(), z.array(z.string().min(1))).default({}),
  protectedPaths: z.array(z.string()),
  /** Optional, so an existing config keeps loading. Without it nothing that runs the branch's code starts. */
  sandbox: SandboxConfigSchema.optional(),
  models: z.object({
    intake: z.string(), builder: z.string(), reviewer: z.string(), approver: z.string(),
  }),
  /**
   * Optional: a reviewer's tier by the job's risk, and by the reviewer's name (which wins). A role with neither
   * falls back to models.reviewer. See docs/reviewers.md.
   */
  reviewerTiers: z.object({
    byRisk: z.partialRecord(Risk, z.string()).optional(),
    byName: z.record(z.string(), z.string()).optional(),
  }).optional(),
  /** Optional: tier name to Claude Code model alias, overriding src/agents.ts DEFAULT_TIERS. */
  tiers: z.record(z.string(), z.string()).optional(),
  routing: z.object({
    always: z.array(z.string()),
    bySurface: z.record(z.string(), z.array(z.string())),
    byRisk: z.record(z.string(), z.array(z.string())),
  }),
}).superRefine((c, ctx) => {
  for (const field of ["riskFloor", "surfacePaths"] as const) {
    for (const s of Object.keys(c[field])) {
      if (!c.surfaces.includes(s)) {
        ctx.addIssue({ code: "custom", path: [field, s], message: `${field} names "${s}", which is not one of config.surfaces` });
      }
    }
  }
});
export type Config = z.infer<typeof ConfigSchema>;

/** The config a job is run with, from `loadJobConfig` (auto-merge.ts): `job merge`, the approver and the queue's rules
 * take this, so the file's own `Config`, which skips the rule, does not compile there. The stage rules take either. */
export type JobConfig = Config & {
  /** Why a declared `autoMerge` was turned off, or null. */
  autoMergeProblem: string | null;
};

/** One starter in the lock: where it stands against the template (the rule is in src/chain.ts). */
export const StarterLockSchema = z.object({
  /** Hash of the template text the file was last in line with; null if no install has it on record. */
  text: z.string().nullable(),
  /** The template commit of that text; absent while it is the lock's own `sha`. */
  since: z.string().nullable().optional(),
  /** Set once an install named the file as possibly stale: the hash of the file, and of the template's text, at that time. */
  named: z.object({ file: z.string(), template: z.string() }).optional(),
});
export type StarterLock = z.infer<typeof StarterLockSchema>;

/** factory/addenda/addenda.lock.json: the sha256 of each project addendum, as it was pinned. The project's own, where factory.lock.json is the template's. */
export const AddendaRecordSchema = z.object({
  schemaVersion: z.literal(1),
  addenda: z.record(z.string(), z.string()),
});

/** factory.lock.json: what was shipped, written by bin/install alone. `agents` is the sha256 of each file in factory/agents. */
export const FactoryLockSchema = z.object({
  schemaVersion: z.literal(1),
  template: z.string(),
  sha: z.string(),
  installedAt: z.string(),
  agents: z.record(z.string(), z.string()).optional(),
  /** Only in an older lock. Install compares with it once, while there is no AddendaRecordSchema file, and does not write it back. */
  addenda: z.record(z.string(), z.string()).optional(),
  /** The work chain's owned files, path to sha256: what a later install may safely remove. */
  chain: z.record(z.string(), z.string()).optional(),
  /** The factory's code (src, bin, dashboard), path to sha256. Absent in an older lock. */
  factory: z.record(z.string(), z.string()).optional(),
  /** The files the project may edit. Absent in an older lock. */
  starters: z.record(z.string(), StarterLockSchema).optional(),
  /** The `owner/name` starters were filled with, null for the placeholder. */
  repo: z.string().nullable().optional(),
});
export type FactoryLock = z.infer<typeof FactoryLockSchema>;
