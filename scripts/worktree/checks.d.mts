// The types the factory (factory/src, TypeScript) reads checks.mjs through.

/** `gh api`: one object, or every page of a list in one array. */
export interface GhReader {
  // The routes and their shapes are checks.mjs's own business.
  get: (route: string) => unknown;
  pages: (route: string) => unknown[];
}
export interface ChecksVerdict {
  /** `cancelled` when that is the worst of them: the code is not at fault, and a re-run may pass. */
  state: "ok" | "wait" | "cancelled" | "fail";
  reason: string;
  /** The checks in that state. */
  names: string[];
}
/** Where GitHub requires checks: a ruleset by its id, or classic protection as null. */
export interface RequiredSource {
  ruleset: number | null;
  contexts: string[];
}
/** What GitHub requires on a branch, by rulesets and by classic protection. Throws when it cannot be read. */
export function requiredSources(gh: GhReader, branch: string, repo?: string): RequiredSource[];
/** A function that reads the verdict on a head. `pr` null: no ready PR has it. `fromDraft`: the caller has just readied it. */
export function checksReader(gh: GhReader, of: { base: string; named: string[]; pr: number | null; fromDraft?: boolean; repo?: string; now?: () => number }): (sha: string) => ChecksVerdict;
