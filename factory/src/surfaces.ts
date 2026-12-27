// The rules over a job's surfaces, which are the project's own (config.json). A job has one or more: their
// reviewers add up (route.ts), the highest floor counts, and one exclusive surface makes the job exclusive.
import { globToRegExp } from "./glob.ts";
import type { Config, Job, Risk } from "./schemas.ts";

const LABEL = "surface:";

export const isSurfaceLabel = (label: string): boolean => label.startsWith(LABEL);
export const surfaceLabel = (surface: string): string => `${LABEL}${surface}`;

/** The named surfaces in config order, each once, and the names config does not have. */
function sortNames(names: string[], config: Config): { surfaces: string[]; unknown: string[] } {
  return { surfaces: config.surfaces.filter((s) => names.includes(s)), unknown: names.filter((s) => !config.surfaces.includes(s)) };
}

/** The surfaces a ticket's `surface:*` labels name, in config order, and why the labels cannot be used, or null. */
export function labelledSurfaces(labels: string[], config: Config): { surfaces: string[]; problem: string | null } {
  const { surfaces, unknown } = sortNames(labels.filter(isSurfaceLabel).map((l) => l.slice(LABEL.length)), config);
  const known = config.surfaces.join(", ");
  if (unknown.length > 0) return { surfaces, problem: `${unknown.map(surfaceLabel).join(", ")} is not one of ${known}` };
  return { surfaces, problem: surfaces.length === 0 ? `needs at least one surface:* label (one of ${known}), found none` : null };
}

/**
 * The surfaces a job goes into intake with: what the ticket's labels say now, since a person may have corrected them,
 * and whatever its diffs added in earlier rounds, which only a person starting the job over can take away.
 */
export function surfacesForIntake(labels: string[], job: Job, config: Config): { surfaces: string[]; problem: string | null } {
  const { surfaces, problem } = labelledSurfaces(labels, config);
  return { surfaces: sortNames([...surfaces, ...job.routes.flatMap((r) => r.fromDiff)], config).surfaces, problem };
}

/** The surfaces a person typed, as `ui,security`. Throws on an unknown one, or none. */
export function parseSurfaces(text: string, config: Config): string[] {
  const { surfaces, unknown } = sortNames(text.split(",").map((s) => s.trim()).filter(Boolean), config);
  const known = config.surfaces.join(", ");
  if (unknown.length > 0) throw new Error(`surface ${unknown.join(", ")} is not one of ${known}`);
  if (surfaces.length === 0) throw new Error(`needs a surface, one of ${known}`);
  return surfaces;
}

const RANK: Record<Risk, number> = { low: 0, medium: 1, high: 2 };

/** `risk`, raised to the highest floor of these surfaces, and the surface that raised it. It is never lowered. */
export function raiseToFloor(risk: Risk, surfaces: string[], config: Config): { risk: Risk; by: string | null } {
  let raised: { risk: Risk; by: string | null } = { risk, by: null };
  for (const s of surfaces) {
    const floor = config.riskFloor[s];
    if (floor !== undefined && RANK[floor] > RANK[raised.risk]) raised = { risk: floor, by: s };
  }
  return raised;
}

/** The surfaces only one job at a time may touch, among these. */
export const exclusiveAmong = (surfaces: string[], config: Config): string[] => surfaces.filter((s) => config.exclusiveSurfaces.includes(s));

/** The surfaces the project's path map (`surfacePaths`) gives these files. */
export function surfacesOfFiles(files: string[], config: Config): string[] {
  return config.surfaces.filter((s) => {
    const patterns = (config.surfacePaths[s] ?? []).map(globToRegExp);
    return files.some((f) => patterns.some((p) => p.test(f)));
  });
}
