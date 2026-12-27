// Routing lives in config.json, so it changes without touching a prompt.
import type { Config, Job, Risk } from "./schemas.ts";
import { raiseToFloor, surfacesOfFiles } from "./surfaces.ts";

export interface Route {
  builder: string;
  reviewers: string[];
}

export function route(surfaces: string[], risk: Risk, config: Config): Route {
  const picked = [
    ...config.routing.always,
    ...surfaces.flatMap((s) => config.routing.bySurface[s] ?? []),
    ...(config.routing.byRisk[risk] ?? []),
  ];
  return { builder: config.models.builder, reviewers: [...new Set(picked)] };
}

export interface Chosen {
  /** The job with the choice recorded on it. */
  job: Job;
  risk: Risk;
  reviewers: string[];
}

/**
 * Chooses this round's reviewers, now that there is a diff to read, and records them on the job. The changed files can
 * add surfaces, which stay on the job from then on (through a reopen too), and raise its risk to their floor. They never
 * take anything away.
 */
export function chooseReviewers(job: Job, files: string[], config: Config): Chosen {
  if (job.risk === null) throw new Error("the job has no risk: intake sets it");
  const added = surfacesOfFiles(files, config).filter((s) => !job.surfaces.includes(s));
  const surfaces = [...job.surfaces, ...added];
  const { risk } = raiseToFloor(job.risk, added, config);
  const { reviewers } = route(surfaces, risk, config);
  // A second run in the same round finds the surfaces of the first already on the job.
  const before = job.routes.find((r) => r.round === job.round)?.fromDiff ?? [];
  const routes = [...job.routes.filter((r) => r.round !== job.round), { round: job.round, reviewers, fromDiff: [...before, ...added] }];
  return { job: { ...job, surfaces, risk, routes }, risk, reviewers };
}

/** The reviewers on record for a round, or null: not reviewed yet, driven by hand, or reviewed before they were recorded. */
export const recordedReviewers = (job: Job, round: number): string[] | null => job.routes.find((r) => r.round === round)?.reviewers ?? null;

/**
 * The reviewers of the current round: the one answer the stage rules, the approver, `job reviewers` and the dashboard
 * share. A round with none on record has those of the job's surfaces and risk. Null while the job has no risk.
 */
export function reviewersOf(job: Job, config: Config): string[] | null {
  return recordedReviewers(job, job.round) ?? (job.risk === null ? null : route(job.surfaces, job.risk, config).reviewers);
}
