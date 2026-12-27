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

/**
 * The job with this round's reviewers chosen and recorded, now that there is a diff to read. The changed files can add
 * surfaces, which stay on the job from then on, and raise its risk to their floor. They never take anything away.
 */
export function chooseReviewers(job: Job, risk: Risk, files: string[], config: Config): Job {
  const added = surfacesOfFiles(files, config).filter((s) => !job.surfaces.includes(s));
  const surfaces = [...job.surfaces, ...added];
  const raised = raiseToFloor(risk, added, config).risk;
  // A second run in the same round finds the surfaces of the first already on the job.
  const before = job.routes.find((r) => r.round === job.round)?.fromDiff ?? [];
  const chosen = { round: job.round, reviewers: route(surfaces, raised, config).reviewers, fromDiff: [...before, ...added] };
  return { ...job, surfaces, risk: raised, routes: [...job.routes.filter((r) => r.round !== job.round), chosen] };
}

/**
 * The reviewers of the current round: the one answer the stage rules, the approver, `job reviewers` and the dashboard
 * share. A round with none on record (not reviewed yet, driven by hand, or reviewed before they were recorded) has
 * those of the job's surfaces and risk. Null while the job has no risk.
 */
export function reviewersOf(job: Job, config: Config): string[] | null {
  const chosen = job.routes.find((r) => r.round === job.round);
  if (chosen !== undefined) return chosen.reviewers;
  return job.risk === null ? null : route(job.surfaces, job.risk, config).reviewers;
}
