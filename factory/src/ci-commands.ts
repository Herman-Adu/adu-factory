// Whether a CI workflow installs from the lockfile and runs verify, with the repo's own package manager. Judged from
// the workflow's text, because it is the repo's own file. Comments are dropped by the caller (doctor.ts).
import { ownWords, type PackageManager } from "../../scripts/worktree/package-manager.mjs";

/** Flags whose value is the next word, so that it is not read as the subcommand. */
const TAKES_VALUE = new Set(["-C", "--dir", "-F", "--filter", "--reporter", "--loglevel", "--cwd", "--cache-folder", "--network-timeout", "--mutex"]);

export function installsAndVerifies(workflow: string, pm: PackageManager): boolean {
  // What the doctor has always asked of an npm repo: the two commands, anywhere in the text.
  if (pm.name === "npm") return /(?<!p)npm ci/.test(workflow) && /(?<!p)npm run verify/.test(workflow);
  const calls = callsOf(workflow, pm.name);
  return (calls.some((args) => installsFrozen(args, pm)) || (pm.name === "pnpm" && pnpmActionInstalls(workflow))) && calls.some(runsVerify);
}

/** The arguments of each call of `tool`, from what the workflow runs: a step's name, or `cache: yarn`, is not a call. */
function callsOf(workflow: string, tool: string): string[][] {
  return workflow.replace(/\\\n/g, " ").split("\n")
    .map((line) => line.replace(/^\s*(?:- +)?\{?\s*(?:(?:run|command): *)?/, "").replace(/["']/g, ""))
    .flatMap((line) => line.split(/[;&|(){}]+/))
    .map((command) => ownWords(command.replace(/\d?>.*$/, "").trim().split(/\s+/)))
    .filter((words) => words[0] === tool)
    .map((words) => words.slice(1));
}

const positional = (args: string[]) => args.filter((w, i) => !w.startsWith("-") && !TAKES_VALUE.has(args[i - 1] ?? ""));

/** An install of the repo that fails rather than change the lockfile. */
function installsFrozen(args: string[], pm: PackageManager): boolean {
  const command = positional(args)[0];
  if (pm.name === "pnpm" && command === "ci") return true;
  // `yarn` alone installs; `pnpm` alone prints its help.
  if (!(command === "install" || (pm.name === "pnpm" ? command === "i" : command === undefined))) return false;
  if (args.some((w) => /^(-g|--global|--lockfile-only|--mode=update-lockfile|--no-(frozen-lockfile|immutable)|--(frozen-lockfile|immutable)=false|--version|--help)$/.test(w))) return false;
  return pm.ciFreezes || args.includes(pm.install.at(-1) as string);
}

/** `run verify`, or the short form without `run`. */
function runsVerify(args: string[]): boolean {
  const [first, second] = positional(args);
  return (first === "run" ? second : first) === "verify";
}

/** pnpm's own actions can run the install: `pnpm/setup` unless told not to, the older `pnpm/action-setup` when told to. */
function pnpmActionInstalls(workflow: string): boolean {
  if (/--no-frozen-lockfile/.test(workflow)) return false; // `run_install` takes arguments
  return workflow.split(/^(?=[ \t]*- )/m).some((step) =>
    (/uses:\s*["']?pnpm\/setup@/.test(step) && !/(?<![\w-])install:\s*["']?false\b/.test(step))
    || (/uses:\s*["']?pnpm\/action-setup@/.test(step) && /run_install:[ \t]*(?!["']?(?:false|null|~))\S/.test(step)));
}
