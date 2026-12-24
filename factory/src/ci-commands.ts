// Whether a CI workflow installs from the lockfile and runs verify, with the repo's own package manager. Judged from
// the workflow's text, because it is the repo's own file. Comments are dropped by the caller (doctor.ts).
import { ownWords, type PackageManager } from "../../scripts/worktree/package-manager.mjs";

/** Flags whose value is the next word, so that it is not read as the subcommand. */
const TAKES_VALUE = new Set(["-C", "--dir", "-F", "--filter", "--reporter", "--loglevel", "--workspace-concurrency", "--store-dir", "--cwd", "--cache-folder", "--network-timeout", "--mutex"]);

export function installsAndVerifies(workflow: string, pm: PackageManager): boolean {
  // What the doctor has always asked of an npm repo: the two commands, anywhere in the text.
  if (pm.name === "npm") return /(?<!p)npm ci/.test(workflow) && /(?<!p)npm run verify/.test(workflow);
  const calls = callsOf(workflow, pm.name);
  return (calls.some((c) => installsFrozen(c, pm)) || (pm.name === "pnpm" && pnpmActionInstalls(workflow))) && calls.some(runsVerify);
}

/** One call of the package manager: what follows it, and whether it is the command itself, not a word behind another one. */
interface Call { args: string[]; first: boolean }

/** Each call of `tool` in what the workflow runs, behind a wrapper such as `xvfb-run` too, but not one that is only printed. */
function callsOf(workflow: string, tool: string): Call[] {
  return shellLines(workflow)
    .flatMap((line) => line.replace(/["']/g, "").split(/[;&|(){}]+/))
    .flatMap((command) => {
      const words = command.replace(/\d?>.*$/, "").trim().replace(/^(?:(?:then|do|else|time) +)+/, "").split(/\s+/);
      if (words[0] === "echo" || words[0] === "printf") return [];
      const first = ownWords(words)[0] === tool;
      // Every word that is the tool: one before it can be a path that only ends in its name.
      return words.flatMap((w, at) => (ownWords([w])[0] === tool ? [{ args: words.slice(at + 1), first: first && !w.includes("/") }] : []));
    });
}

/** A YAML key whose value is a command: `run`, and action inputs such as `command`, `install-command`, `runCmd` and `script`. */
const COMMAND_KEY = "[\\w-]*(?:run|command|cmd|script)";
const FOLDED = new RegExp(`^(\\s*(?:- +)?)${COMMAND_KEY}: *>[-+]?\\s*$`, "i");
const INLINE = new RegExp(`(?:^|[\\s{,])${COMMAND_KEY}: +(.*)$`, "i");
const OTHER_KEY = /^\s*(?:- +)?[\w-]+:(?:\s|$)/;

/** The lines a shell gets: the value of a command key, and any line that is no other YAML key. */
function shellLines(workflow: string): string[] {
  const lines = workflow.replace(/\\\n/g, " ").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    const column = FOLDED.exec(line)?.[1]?.length;
    if (column === undefined) {
      out.push(INLINE.exec(line)?.[1] ?? (OTHER_KEY.test(line) ? "" : line));
      continue;
    }
    // `>` makes one line of those indented deeper than its key.
    const body: string[] = [];
    while (i + 1 < lines.length && (lines[i + 1] as string).search(/\S/) > column) body.push((lines[++i] as string).trim());
    out.push(body.join(" "));
  }
  return out;
}

/** The words that are neither a flag nor a flag's value. */
export const positional = (args: string[]) => args.filter((w, i) => !w.startsWith("-") && !TAKES_VALUE.has(args[i - 1] ?? ""));

/** An install of the repo that fails rather than change the lockfile. */
function installsFrozen({ args, first }: Call, pm: PackageManager): boolean {
  const command = positional(args)[0];
  if (pm.name === "pnpm" && command === "ci") return true;
  // `yarn` alone installs, but not as the last word of `corepack enable yarn`; `pnpm` alone prints its help.
  if (!(command === "install" || (pm.name === "pnpm" ? command === "i" : command === undefined && first))) return false;
  if (args.some((w) => /^(-g|--global|--lockfile-only|--mode=update-lockfile|--no-(frozen-lockfile|immutable)|--(frozen-lockfile|immutable)=false|-v|--version|-h|--help)$/.test(w))) return false;
  return pm.ciFreezes || args.includes(pm.install.at(-1) as string);
}

/** `run verify`, or the short form without `run`. */
function runsVerify({ args }: Call): boolean {
  const [first, second] = positional(args);
  return (first === "run" ? second : first) === "verify";
}

/** pnpm's own actions can run the install: `pnpm/setup` unless told not to, the older `pnpm/action-setup` when told to. */
function pnpmActionInstalls(workflow: string): boolean {
  // Split at the steps, not at a list inside one: `run_install` can be a list, with arguments.
  return workflow.split(/^(?=[ \t]*- +(?:\{|(?:uses|name|id|if|with|env|run):))/m).some((step) => !/--no-frozen-lockfile/.test(step) && (
    (/uses:\s*["']?pnpm\/setup@/.test(step) && !/(?<![\w-])install:\s*["']?false\b/.test(step))
    || (/uses:\s*["']?pnpm\/action-setup@/.test(step) && /run_install:[ \t]*(?!["']?(?:false|null|~))\S/.test(step))));
}
