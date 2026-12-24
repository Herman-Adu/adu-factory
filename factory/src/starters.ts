// The two starters that hold package manager commands, as install writes them into a repo. The template's own are
// for npm, and an npm repo gets them byte for byte.
import { runScript, type PackageManager } from "../../scripts/worktree/package-manager.mjs";
import type { ChainConfig } from "../../scripts/worktree/config.mjs";
import type { Checks } from "./schemas.ts";

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** `worktree.config.json`: `postSetup` installs the dependencies of a new worktree. */
export function worktreeConfigStarter(text: string, pm: PackageManager): string {
  return pm.name === "npm" ? text : json({ ...(JSON.parse(text) as ChainConfig), postSetup: [pm.setup] });
}

/** `factory/checks.json`: each check that runs a package.json script. */
export function checksStarter(text: string, pm: PackageManager): string {
  if (pm.name === "npm") return text;
  const starter = JSON.parse(text) as Checks;
  const command = (c: string) => {
    const script = /^npm (?:run )?(\S+)$/.exec(c)?.[1];
    return script === undefined ? c : runScript(pm, script).join(" ");
  };
  return json({ ...starter, checks: starter.checks.map((c) => ({ ...c, command: command(c.command) })) });
}
