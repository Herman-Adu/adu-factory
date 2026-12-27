// The types of what the factory (TypeScript, its tests included) uses of lib.mjs; not the whole module.
export interface Tree {
  path: string;
  branch: string | null;
  /** Why it is locked, "" when no reason was given; null when it is not. */
  locked: string | null;
}
export const NO_DIFF_LABEL: string;
export function parseWorktrees(text: string): Tree[];
export function isValidBranch(name: string): boolean;
export function branchFromIssue(issue: { number: number; title: string; labels?: Array<string | { name: string }> }): string;
export function isInside(child: string, parent: string): boolean;
