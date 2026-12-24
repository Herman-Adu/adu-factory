// Whether a CI workflow installs from the lockfile and runs verify, with the repo's own package manager. Judged from
// the workflow's text, because it is the repo's own file. Comments are dropped by the caller (doctor.ts).
import { ownWords, type PackageManager } from "../../scripts/worktree/package-manager.mjs";

/** Flags whose value is the next word, so that it is not read as the subcommand. */
const TAKES_VALUE = new Set(["-C", "--dir", "-F", "--filter", "--reporter", "--loglevel", "--workspace-concurrency", "--cwd", "--cache-folder", "--network-timeout", "--mutex"]);

export function installsAndVerifies(workflow: string, pm: PackageManager): boolean {
  // What the doctor has always asked of an npm repo: the two commands, anywhere in the text.
  if (pm.name === "npm") return /(?<!p)npm ci/.test(workflow) && /(?<!p)npm run verify/.test(workflow);
  const calls = callsOf(workflow, pm.name);
  return (calls.some((c) => installsFrozen(c, pm)) || (pm.name === "pnpm" && pnpmActionInstalls(workflow))) && calls.some(runsVerify);
}

/** One call of the package manager: what follows it, and whether anything but variables and Corepack came before it. */
interface Call { args: string[]; wrapped: boolean }

/** Each call of `tool` in what the workflow runs, behind a wrapper such as `xvfb-run` too. */
function callsOf(workflow: string, tool: string): Call[] {
  return shellLines(workflow)
    .flatMap((line) => line.replace(/["']/g, "").split(/[;&|(){}]+/))
    .flatMap((command) => {
      const words = command.replace(/\d?>.*$/, "").trim().split(/\s+/);
      const at = words.findIndex((w) => ownWords([w])[0] === tool);
      return at === -1 ? [] : [{ args: words.slice(at + 1), wrapped: ownWords(words)[0] !== tool }];
    });
}

/** The lines a shell gets: the value of a `run` (or a retry action's `command`), and any line that is no other YAML key. */
function shellLines(workflow: string): string[] {
  return workflow
    .replace(/\\\n/g, " ")
    // `run: >` folds its lines into one.
    .replace(/^([ \t]*)(- +)?run: *>[-+]?[ \t]*\n((?:\1[ \t]+.*(?:\n|$))+)/gm, (_all, indent: string, dash: string | undefined, body: string) => `${indent}${dash ?? ""}run: ${body.trim().replace(/\s*\n\s*/g, " ")}\n`)
    .split("\n")
    .map((line) => /(?:^|[\s{,])(?:run|command): *(.*)$/.exec(line)?.[1] ?? (/^\s*(?:- +)?[\w-]+:(?:\s|$)/.test(line) ? "" : line));
}

const positional = (args: string[]) => args.filter((w, i) => !w.startsWith("-") && !TAKES_VALUE.has(args[i - 1] ?? ""));

/** An install of the repo that fails rather than change the lockfile. */
function installsFrozen({ args, wrapped }: Call, pm: PackageManager): boolean {
  const command = positional(args)[0];
  if (pm.name === "pnpm" && command === "ci") return true;
  // `yarn` alone installs, but not as the last word of `corepack enable yarn`; `pnpm` alone prints its help.
  if (!(command === "install" || (pm.name === "pnpm" ? command === "i" : command === undefined && !wrapped))) return false;
  if (args.some((w) => /^(-g|--global|--lockfile-only|--mode=update-lockfile|--no-(frozen-lockfile|immutable)|--(frozen-lockfile|immutable)=false|--version|--help)$/.test(w))) return false;
  return pm.ciFreezes || args.includes(pm.install.at(-1) as string);
}

/** `run verify`, or the short form without `run`. */
function runsVerify({ args }: Call): boolean {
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
