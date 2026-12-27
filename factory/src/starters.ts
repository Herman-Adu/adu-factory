// The starters install proposes from what the repo has: its package manager, its package.json scripts and its frameworks.
// They are written only where absent, and the dry run prints them, for a person to confirm. A repo that tells nothing
// gets the template's own files, with no check marked as the tests.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { runScript, type PackageManager } from "../../scripts/worktree/package-manager.mjs";
import type { ChainConfig } from "../../scripts/worktree/config.mjs";
import type { Checks, Config } from "./schemas.ts";

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export type Scripts = Record<string, string>;

interface PackageJson { scripts?: Scripts; dependencies?: Record<string, string>; devDependencies?: Record<string, string> }

function readPackage(file: string): PackageJson {
  try {
    return (JSON.parse(fs.readFileSync(file, "utf8")) as PackageJson | null) ?? {};
  } catch {
    return {}; // absent or broken: it tells nothing, and the doctor names it
  }
}

/** The scripts of the repo's root package.json. */
export const readScripts = (target: string): Scripts => readPackage(path.join(target, "package.json")).scripts ?? {};

/** Every dependency any tracked package.json names, so those of a monorepo's packages too. */
export function readDependencies(target: string): Set<string> {
  const tracked = execFileSync("git", ["ls-files", "-z", "--", ":(glob)**/package.json"], { cwd: target, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const files = new Set(["package.json", ...tracked.split("\0").filter(Boolean)]);
  return new Set([...files].flatMap((f) => {
    const { dependencies, devDependencies } = readPackage(path.join(target, f));
    return Object.keys({ ...dependencies, ...devDependencies });
  }));
}

/** What a repo checks with, in the order to run it: the names each script goes by, how long it may take, and whether it is the tests. */
const CHECKS: Array<{ names: string[]; timeoutSeconds: number; runsTests?: true }> = [
  { names: ["typecheck", "type-check", "check-types"], timeoutSeconds: 120 },
  { names: ["lint"], timeoutSeconds: 300 },
  { names: ["test"], timeoutSeconds: 300, runsTests: true },
  { names: ["build"], timeoutSeconds: 600 },
];

/** The repo's own scripts among those; none when it has none, and the starter's then stand for the person to add. */
function checksIn(scripts: Scripts): Array<{ name: string; timeoutSeconds: number; runsTests?: true }> {
  // `npm init` writes a `test` that only fails.
  const has = (name: string) => typeof scripts[name] === "string" && !/no test specified/.test(scripts[name]);
  return CHECKS.flatMap(({ names, ...rest }) => names.filter(has).slice(0, 1).map((name) => ({ name, ...rest })));
}

/** `worktree.config.json`: `postSetup` installs the dependencies of a new worktree, `verify.steps` are the repo's checks. */
export function worktreeConfigStarter(text: string, pm: PackageManager, scripts: Scripts = {}): string {
  const own = checksIn(scripts).map((c) => c.name);
  if (pm.name === "npm" && own.length === 0) return text;
  const starter = JSON.parse(text) as ChainConfig;
  const steps = own.length > 0 ? own : starter.verify.steps;
  if (pm.name === "npm" && steps.join() === starter.verify.steps.join()) return text;
  return json({ ...starter, postSetup: [pm.setup], verify: { ...starter.verify, steps } });
}

/** `factory/checks.json`: each check that runs a package.json script. Only a repo with a test script gets one marked as the tests. */
export function checksStarter(text: string, pm: PackageManager, scripts: Scripts = {}): string {
  const starter = JSON.parse(text) as Checks;
  const own = checksIn(scripts);
  const command = (name: string) => runScript(pm, name).join(" ");
  if (own.length === 0) return json({ ...starter, checks: starter.checks.map(({ runsTests: _, ...c }) => (pm.name === "npm" ? c : { ...c, command: command(c.name) })) });
  const same = own.map((c) => c.name).join() === starter.checks.map((c) => c.name).join();
  if (pm.name === "npm" && same) return text;
  return json({ ...starter, checks: same ? starter.checks.map((c) => ({ ...c, command: command(c.name) })) : own.map(({ name, ...rest }) => ({ name, command: command(name), ...rest })) });
}

/**
 * `factory/config.json`. The template's surfaces name no framework. A repo with a Strapi in it gets that CMS's two kinds
 * of change by name: its schema, which only one job at a time may touch, and its content.
 */
export function configStarter(text: string, dependencies: Set<string>): string {
  if (!dependencies.has("@strapi/strapi")) return text;
  const starter = JSON.parse(text) as Config;
  const named = (s: string) => (s === "schema" ? "strapi-schema" : s);
  const keys = <T>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [named(k), v]));
  return json({
    ...starter,
    surfaces: starter.surfaces.flatMap((s) => (s === "schema" ? ["strapi-schema", "strapi-content"] : [s])),
    exclusiveSurfaces: starter.exclusiveSurfaces.map(named),
    riskFloor: keys(starter.riskFloor),
    surfacePaths: keys(starter.surfacePaths),
    routing: { ...starter.routing, bySurface: keys(starter.routing.bySurface) },
  });
}
