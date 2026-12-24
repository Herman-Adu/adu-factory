// Retiring factory/worktree.json, the factory's own copy of what worktree.config.json says. An install removes
// it when that loses nothing the project chose; otherwise it stops and names each difference (bin/install.ts).
import { isDeepStrictEqual } from "node:util";

import type { ChainConfig } from "../../scripts/worktree/config.mjs";

export const WORKTREE_JSON = "factory/worktree.json";

/** The only starter ever shipped. */
const STARTER = { base: "main", copy: [".env.local", ".env"], postSetup: [["npm", "ci", "--prefer-offline"]], devServer: null };
/** What the file's settings meant when it left them out. */
const DEFAULTS: Record<string, unknown> = { base: "main", copy: [], postSetup: [], devServer: null };

export interface Retirement {
  /** It is the unedited starter, or says the same as worktree.config.json. */
  remove: boolean;
  /** Each setting where the two are not the same, one line each. Of the unedited starter: what stops applying. */
  differences: string[];
}

/** @param text the file's content @param config what worktree.config.json says, or will once it is written */
export function retireWorktreeJson(text: string, config: ChainConfig): Retirement {
  let old: unknown;
  try {
    old = JSON.parse(text);
  } catch {
    return { remove: false, differences: ["it is not valid JSON"] };
  }
  if (typeof old !== "object" || old === null || Array.isArray(old)) return { remove: false, differences: ["it is not a JSON object"] };

  const now: Record<string, unknown> = { ...config };
  const said: Record<string, unknown> = { ...DEFAULTS, ...old };
  const differences = Object.entries(said).flatMap(([key, value]) => {
    if (!(key in DEFAULTS)) return [`"${key}" was never a setting of this file, so it had no effect`];
    if (isDeepStrictEqual(value, now[key])) return [];
    return [`"${key}" is ${JSON.stringify(value)}, but worktree.config.json has ${JSON.stringify(now[key])}`];
  });
  return { remove: differences.length === 0 || isDeepStrictEqual(old, STARTER), differences };
}
