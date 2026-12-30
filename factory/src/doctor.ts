// The doctor: small pure checks of an installed repo. Each takes what it reads as arguments and
// returns a finding (ok, warn or fail, with the one-line fix). Nothing here writes, and nothing here
// calls the network: `gh` and the filesystem reach a check only through `Probe`, so a test hands it
// a fake. `bin/doctor.ts` builds the real probe.
import { messageOf } from "./attempt.ts";
import { MANAGER_TOOLS, ownWords, packageManagerOf, runScript, strayLockfiles, type PackageManager } from "../../scripts/worktree/package-manager.mjs";
import { requiredSources, type RequiredSource } from "../../scripts/worktree/checks.mjs";
import { NO_DIFF_LABEL } from "../../scripts/worktree/lib.mjs";
import { serversOf } from "../../scripts/worktree/servers.mjs";
import { parseConfig, type ChainConfig } from "../../scripts/worktree/config.mjs";
import { ADDENDA_DIR, ADDENDA_RECORD, addendaDrift, addendaProblems, addendumFiles } from "./addenda.ts";
import { INSTALL_AGAIN, hashText } from "./agents.ts";
import { autoMergeProblem } from "./auto-merge.ts";
import { FACTORY_ALLOW } from "./chain-manifest.mjs";
import { installsAndVerifies, positional } from "./ci-commands.ts";
import { ChecksSchema, FactoryLockSchema, type Config, type SandboxConfig, type FactoryLock } from "./schemas.ts";

export type Level = "ok" | "warn" | "fail";
export interface Finding {
  check: string;
  level: Level;
  /** What was found. */
  message: string;
  /** The one-line fix, for a warn or a fail. */
  fix?: string;
}

/** Everything a check may read. `gh` returns the parsed body of a GET, every page flattened for a list. */
export interface Probe {
  /** Text of a file under the target, or null when it is absent. */
  read: (rel: string) => string | null;
  /** What stops a safe sandbox from this template on this machine; none when nothing does. */
  sandbox: (template: string) => string[];
  /** Names in a directory under the target; none when it is absent. */
  list: (rel: string) => string[];
  /** `gh api <path>`; throws when the call fails. */
  gh: (path: string) => unknown;
  /** True when git ignores the path (`git check-ignore`). */
  ignored: (rel: string) => boolean;
  /** `owner/name` of the target's origin, or null. */
  repo: string | null;
}

type Raw = Record<string, unknown>;
type Lock = FactoryLock;
const ok = (check: string, message: string): Finding => ({ check, level: "ok", message });
const warn = (check: string, message: string, fix: string): Finding => ({ check, level: "warn", message, fix });
const fail = (check: string, message: string, fix: string): Finding => ({ check, level: "fail", message, fix });

function parseJson(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export const reason = (e: unknown) => (messageOf(e)).split("\n")[0] as string;

const SETUP = "run `node factory/bin/setup.ts`";

/** The lock, parsed once for the checks that read it. */
export function readLock(probe: Probe): Lock | null {
  const lock = FactoryLockSchema.safeParse(parseJson(probe.read("factory.lock.json")));
  return lock.success ? lock.data : null;
}

/** How far the installed pin is behind the template's `main`. */
export function checkLockBehind(probe: Probe, lock: Lock | null = readLock(probe)): Finding {
  const name = "lock-behind";
  if (lock === null) return fail(name, "factory.lock.json is missing or unreadable", INSTALL_AGAIN);
  const { template, sha } = lock;
  try {
    const c = probe.gh(`repos/${template}/compare/${sha}...main`) as Raw;
    const behind = Number(c["ahead_by"]);
    if (!Number.isInteger(behind)) return warn(name, `could not tell how far ${sha.slice(0, 12)} is behind ${template}`, "check the lock's sha exists in the template");
    return behind === 0
      ? ok(name, `pinned ${sha.slice(0, 12)} is the template's main`)
      : warn(name, `pinned ${sha.slice(0, 12)} is ${behind} commit(s) behind ${template} main`, INSTALL_AGAIN);
  } catch (e) {
    return warn(name, `could not compare the pin with ${template}: ${reason(e)}`, "run `gh auth status`, then re-run the doctor");
  }
}

/** A chain, factory or agent file whose hash no longer matches the lock was edited locally (or is gone). */
export function checkChainEdited(probe: Probe, lock: Lock | null = readLock(probe)): Finding {
  const name = "chain-edited";
  if (lock === null) return fail(name, "factory.lock.json is missing or unreadable", INSTALL_AGAIN);
  const files: Record<string, string> = { ...lock.chain, ...lock.factory };
  for (const [f, h] of Object.entries(lock.agents ?? {})) files[`factory/agents/${f}`] = h;
  const edited: string[] = [];
  for (const [rel, hash] of Object.entries(files)) {
    const text = probe.read(rel);
    if (text === null || hashText(text) !== hash) edited.push(rel);
  }
  if (edited.length === 0) return ok(name, `${Object.keys(files).length} chain, factory and agent file(s) match the lock`);
  const shown = edited.slice(0, 5).join(", ") + (edited.length > 5 ? `, and ${edited.length - 5} more` : "");
  return fail(name, `edited or missing against the lock: ${shown}`, "these are template-owned: revert them, or change them in the template");
}

/** The project's own addenda: each one usable, and exactly as it was pinned in the project's own record. The lock says only which agents there are. */
export function checkAddenda(probe: Probe, lock: Lock | null = readLock(probe)): Finding {
  const name = "addenda";
  if (lock === null) return fail(name, "factory.lock.json is missing or unreadable", INSTALL_AGAIN);
  const agents = Object.keys(lock.agents ?? {}).filter((f) => f.endsWith(".agent.md")).map((f) => f.slice(0, -".agent.md".length));
  const files = addendumFiles(probe.list(ADDENDA_DIR), (f) => probe.read(`${ADDENDA_DIR}/${f}`));
  const unusable = addendaProblems(files, agents);
  if (unusable.length > 0) return fail(name, `${ADDENDA_DIR}: ${unusable.join("; ")}`, "fix or delete the file, then run `node factory/bin/agent.ts pin`");
  const drift = addendaDrift(files, probe.read(ADDENDA_RECORD));
  if (drift.length > 0) return fail(name, `${ADDENDA_DIR}: ${drift.join("; ")}`, `revert it, or if the change is meant run \`node factory/bin/agent.ts pin\` and commit ${ADDENDA_RECORD} with it`);
  const count = files.size;
  return ok(name, count === 0 ? `no project addenda in ${ADDENDA_DIR}` : `${count} project addend${count === 1 ? "um matches" : "a match"} ${ADDENDA_RECORD}`);
}

/** Which package manager the repo uses, and that its checks run no other: the builder has to run them, and is allowed only that one. */
export function checkPackageManager(probe: Probe): { finding: Finding; pm: PackageManager | null } {
  const name = "package-manager";
  let pm: PackageManager;
  try {
    pm = packageManagerOf(probe.read);
  } catch (e) {
    return { finding: fail(name, reason(e), 'name it in package.json, for example "packageManager": "pnpm@10.0.0"'), pm: null };
  }
  return { finding: judgeChecks(probe, pm), pm };
}

function judgeChecks(probe: Probe, pm: PackageManager): Finding {
  const name = "package-manager";
  const text = probe.read("factory/checks.json");
  const parsed = ChecksSchema.safeParse(parseJson(text));
  if (text !== null && !parsed.success) return fail(name, "factory/checks.json is not a valid list of checks, so no job can be built or gated", "fix it; the template's factory/checks.json shows the shape");
  // Corepack counts as foreign: the builder's allowed commands start with the package manager itself.
  const denied = (command: string) => command.split(/[&|;()]+/).some((part) => {
    const [tool = ""] = ownWords(part.trim().split(/\s+/));
    return /^(\w+=\S*\s+)*corepack\s/.test(part.trim()) || (MANAGER_TOOLS.includes(tool) && !pm.tools.includes(tool));
  });
  const foreign = (parsed.success ? parsed.data.checks : []).filter((c) => denied(c.command));
  if (foreign.length > 0) {
    return fail(name, `the repo uses ${pm.name}, so the builder cannot run: ${foreign.map((c) => `${c.name} (${c.command})`).join(", ")}`, `use ${pm.name} in factory/checks.json, for example \`${runScript(pm, "test").join(" ")}\``);
  }
  const stray = strayLockfiles(probe.read);
  return stray.length === 0
    ? ok(name, `the repo uses ${pm.name}`)
    : warn(name, `the repo is taken for an npm one, but also has ${stray.join(" and ")}`, 'delete the lockfile that is not used, or set "packageManager" in package.json');
}

/** The jobs of a workflow: the name each reports its check under (`name:`, else its id), and its own `if`. */
function jobsOf(workflow: string): Array<{ check: string; condition: string }> {
  const section = /^jobs:[ \t]*\n((?:[ \t]+.*(?:\n|$)|[ \t]*\n)*)/m.exec(workflow)?.[1] ?? "";
  // A file may indent by any width, so a level is as deep as its first line.
  const depth = (text: string) => /^( +)\S/m.exec(text)?.[1]?.length ?? 1;
  const pad = depth(section);
  return [...section.matchAll(new RegExp(`^ {${pad}}([\\w-]+):[ \\t]*(?:\\n|$)((?: {${pad + 1},}.*(?:\\n|$)|[ \\t]*\\n)*)`, "gm"))].map(([, id = "", block = ""]) => {
    const value = (key: string) => new RegExp(`^ {${depth(block)}}${key}:[ \\t]*(.+?)[ \\t]*$`, "m").exec(block)?.[1];
    return { check: value("name")?.replace(/^(["'])(.*)\1$/, "$2") ?? id, condition: value("if") ?? "" };
  });
}

/** Comments dropped: they name jobs and commands too, and must not satisfy the contract. */
const withoutComments = (workflow: string) => workflow.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).map((l) => l.replace(/\s+#.*$/, "")).join("\n");

/**
 * May a job of this name report this check? A matrix job without its own `name:` reports `<job> (<values>)`, a job of a
 * called workflow `<job> / <its job>`, and an expression in a `name:` can be any text here.
 */
function reportsAs(job: string, check: string): boolean {
  const literal = job.split(/\$\{\{.*?\}\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${literal.join(".*")}( \\(.*| / .*)?$`).test(check);
}

/** The parts of a text between its commas, those inside brackets left alone. */
function topLevelParts(text: string): string[] {
  let depth = 0;
  const parts = [""];
  for (const c of text) {
    if ("[{".includes(c)) depth += 1;
    if ("]}".includes(c)) depth -= 1;
    if (c === "," && depth === 0) parts.push("");
    else parts[parts.length - 1] += c;
  }
  return parts;
}

/** Each bracketed value on one line, as YAML reads it: a line break inside brackets, or before them, is a space. */
function joinBrackets(text: string): string {
  let depth = 0;
  return [...text.replace(/:[ \t]*\n\s*(?=[[{])/g, ": ")].map((c) => {
    if ("[{".includes(c)) depth += 1;
    if ("]}".includes(c)) depth -= 1;
    return c === "\n" && depth > 0 ? " " : c;
  }).join("");
}

/** The events in a workflow's `on:`, each with what is set for it, in either of YAML's styles; null when there is no `on:` to be found. */
function eventsOf(workflow: string): Map<string, string> | null {
  const found = /^["']?on["']?(:.*(?:\n(?:[ \t]+|- |[\]}]).*|\n[ \t]*(?=\n))*)/m.exec(workflow)?.[1];
  const on = joinBrackets(found ?? "").replace(/^:/, "");
  if (on.trim() === "") return null;
  const indent = (l: string) => l.search(/\S/);
  const lines = on.split("\n").filter((l) => l.trim() !== "");
  // One entry an event, with what is indented under it.
  const entries = /^[[{]/.test(on.trim()) ? topLevelParts(on.trim().slice(1, -1)) : lines.reduce<string[]>((all, line) => {
    if (indent(line) === indent(lines[0] as string)) all.push(line);
    else all[all.length - 1] += `\n${line}`;
    return all;
  }, []);
  return new Map(entries.map((entry) => {
    const [name = ""] = /\w+/.exec(entry) ?? [];
    return [name, entry.slice(entry.indexOf(name) + name.length)];
  }));
}

/**
 * May a pull request start this workflow? A push may, to the PR's own branch, unless it is limited to tags or to branches
 * named in full. One whose `on:` cannot be found may.
 */
function runsOnPullRequests(workflow: string): boolean {
  const events = eventsOf(workflow);
  if (events === null || events.has("pull_request") || events.has("pull_request_target")) return true;
  const push = events.get("push");
  if (push === undefined) return false;
  const branches = /\bbranches:( *\[[^\]]*\]|.*(?:\n[ \t]*- .*)*)/.exec(push)?.[1];
  return branches === undefined ? !/\btags:/.test(push) : branches.includes("*");
}

/** The names under which the jobs of these workflows report on a pull request. */
export const jobNamesOnPullRequests = (workflows: string[]): string[] =>
  [...new Set(workflows.map(withoutComments).filter(runsOnPullRequests).flatMap(jobsOf).map((j) => j.check))];

/** Does one of these jobs report this check? */
export const reportedBy = (jobs: string[], check: string): boolean => jobs.some((job) => reportsAs(job, check));

/**
 * The CI workflow is the repo's own file, so it is judged from its text, not by byte equality: the
 * contract is what the chain depends on (see the README, "Steps in each installed repo").
 * @param pm the repo's package manager; null when that is not known, and its commands are then not judged
 * @param required the check names in worktree.config.json; with none, no job is looked for
 */
export function checkCiContract(workflow: string | null, pm: PackageManager | null, required: string[]): Finding {
  const name = "ci-contract";
  if (workflow === null) return fail(name, ".github/workflows/ci.yml is missing", "add a workflow with a job that runs the verify script; see the template's .github/workflows/ci.yml");
  workflow = withoutComments(workflow);
  const problems: string[] = [];
  const jobs = jobsOf(workflow).filter((j) => required.some((name) => reportsAs(j.check, name)));
  if (required.length > 0 && jobs.length === 0) problems.push(`no job named ${required.map((n) => `\`${n}\``).join(" or ")}`);
  if (!/ready_for_review/.test(workflow)) problems.push("does not run on `ready_for_review`, so marking a draft ready starts no run");
  if (jobs.length > 0 && !jobs.some((j) => /pull_request\.draft/.test(j.condition))) {
    problems.push(`the ${jobs.map((j) => `\`${j.check}\``).join(" or ")} job does not skip drafts (\`if\` has no \`pull_request.draft\`)`);
  }
  // Only the concurrency block's group.
  const concurrency = /^concurrency:[ \t]*\n((?: +.*\n?)*)/m.exec(workflow)?.[1] ?? "";
  const group = /^ +group:[ \t]*(.+)$/m.exec(concurrency)?.[1] ?? "";
  if (!/pull_request\.draft/.test(group)) problems.push("the concurrency group has no draft state, so a skipped draft run cancels the real `ready_for_review` run (#137)");
  if (pm !== null && !installsAndVerifies(workflow, pm)) problems.push(`does not run \`${pm.install.join(" ")}\` then \`${runScript(pm, "verify").join(" ")}\``);
  return problems.length === 0
    ? ok(name, "ci.yml meets the chain's contract")
    : fail(name, problems.join("; "), `${pm?.name === "npm" ? "copy the template's .github/workflows/ci.yml, or " : ""}apply the fix named above to yours`);
}

/** The `package.json` scripts the chain calls by name, and what each has to be. */
export const CHAIN_SCRIPTS: Record<string, string> = { verify: "node scripts/verify.mjs", "skills:check": "node scripts/skills-vendor.mjs check", "skills:pull": "node scripts/skills-vendor.mjs pull" };

/** The `package.json` scripts the chain calls, `zod`, and the `.nvmrc` CI reads. */
export function checkPackage(probe: Probe, pm: PackageManager | null): Finding[] {
  const pkg = parseJson(probe.read("package.json")) as { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } | undefined;
  if (pkg === undefined) return [fail("package-json", "package.json is missing or unreadable", `add one with \`zod\` as a dependency and the scripts ${Object.entries(CHAIN_SCRIPTS).map(([k, v]) => `"${k}": "${v}"`).join(", ")}`)];
  const out: Finding[] = [];
  const missing = Object.entries(CHAIN_SCRIPTS).filter(([k, v]) => pkg.scripts?.[k] !== v).map(([k, v]) => `"${k}": "${v}"`);
  out.push(missing.length === 0 ? ok("package-scripts", "the chain's package.json scripts are present") : fail("package-scripts", `missing or different: ${missing.join(", ")}`, "add them to package.json `scripts`"));
  out.push(pkg.dependencies?.["zod"] !== undefined || pkg.devDependencies?.["zod"] !== undefined ? ok("zod", "zod is a dependency") : fail("zod", "zod is not a dependency", pm === null ? "add zod to package.json `dependencies`" : [...pm.add, "zod"].join(" ")));
  out.push(probe.read(".nvmrc") !== null ? ok("nvmrc", ".nvmrc is present") : fail("nvmrc", ".nvmrc is missing; CI's setup-node reads it", "add .nvmrc with Node's major (24 or later)"));
  return out;
}

/** A flag that sends the package manager to another package.json, or lets a script be missing. */
const ELSEWHERE = /^(-w|-ws|-C|-F|-r|--(workspaces?|workspace-root|prefix|dir|cwd|filter|recursive|if-present))(=.*)?$/;

/** What pnpm and yarn do themselves, so that `pnpm audit` is not read as short for `pnpm run audit`. */
const OWN_COMMANDS = new Set((
  "access add approve-builds audit autoclean bin cache cat-file cat-index check ci completion config constraints create dedupe deploy dlx doctor env exec explain "
  + "fetch find-hash generate-lock-entry get global help i import info init install install-test it la licenses link list ll ln login logout ls node npm outdated owner pack "
  + "patch patch-commit patch-remove plugin policies prune publish rb rebuild recursive remove restart rm root search self-update server set setup stage start stop store tag team un "
  + "uninstall unlink unplug up update upgrade upgrade-interactive version versions view why workspace workspaces").split(" "));

/**
 * The root's package.json scripts a command of checks.json needs. One it cannot tell, such as a call in another folder or
 * a selector of several scripts, is left out.
 * @param installed may this name be an installed command instead? Asked for the forms that start one: `pnpm x`, `yarn x` and `yarn run x`
 */
function scriptsNeeded(command: string, pm: PackageManager, installed: (name: string) => boolean): string[] {
  const parts = command.replace(/["']/g, "").split(/[&|;()]+/).map((part) => ownWords(part.trim().split(/\s+/)));
  if (parts.some((words) => words.includes("cd") || words.includes("pushd"))) return [];
  return parts.flatMap(([tool, ...rest]) => {
    const end = rest.indexOf("--");
    const args = end === -1 ? rest : rest.slice(0, end);
    if (tool !== pm.name || args.some((a) => ELSEWHERE.test(a))) return [];
    const [verb, script] = positional(args);
    if (verb === "test") return ["test"];
    const run = verb === "run" || verb === "run-script";
    const name = run ? script : pm.name !== "npm" && !OWN_COMMANDS.has(verb ?? "") ? verb : undefined;
    if (name === undefined || !/^[\w:.-]+$/.test(name)) return [];
    return (run && pm.name !== "yarn") || !installed(name) ? [name] : [];
  });
}

/** Every check must name a script that exists: a step of `verify`, and a command in factory/checks.json. None without a package.json, which has its own finding. */
export function checkScripts(probe: Probe, pm: PackageManager | null, steps: string[]): Finding[] {
  const name = "check-scripts";
  const pkg = parseJson(probe.read("package.json")) as { scripts?: Record<string, string> } | undefined;
  if (pkg === undefined) return [];
  const checks = ChecksSchema.safeParse(parseJson(probe.read("factory/checks.json")));
  // With nothing installed there is no telling, so any name may be a command.
  const commands = probe.list("node_modules/.bin");
  const installed = (command: string) => commands.length === 0 || commands.includes(command);
  const missing = (script: string) => pkg.scripts?.[script] === undefined;
  const problems = [
    ...steps.filter(missing).map((s) => `\`${s}\` in worktree.config.json verify.steps`),
    ...(checks.success && pm !== null ? checks.data.checks : []).flatMap((c) => scriptsNeeded(c.command, pm as PackageManager, installed).filter(missing).map((s) => `\`${s}\` in factory/checks.json (${c.name}: ${c.command})`)),
  ];
  return [problems.length === 0
    ? ok(name, "every check names a package.json script that exists")
    : fail(name, `package.json has no script ${problems.join(", ")}`, "add the script, or name the one this repo has")];
}

/** `autoMerge` merges with nobody watching, so a check has to be marked as the tests. With it off, a person merges and no mark is needed. */
export function checkAutoMerge(probe: Probe, autoMerge: boolean): Finding {
  const name = "auto-merge";
  if (!autoMerge) return ok(name, "autoMerge is off, so a person merges");
  const checks = ChecksSchema.safeParse(parseJson(probe.read("factory/checks.json")));
  const problem = autoMergeProblem(checks.success ? checks.data : null);
  return problem === null
    ? ok(name, "autoMerge is on, and a check is marked as the tests")
    : fail(name, `autoMerge is on, but ${problem}; a person has to merge every PR`, 'add `"runsTests": true` to the check that runs the tests; in a repo with no tests, set `autoMerge` to false in factory/config.json and make the first ticket a test setup');
}

/** What `/factory run` runs, one call of each command its skill names (a test holds the two together). With `autoMerge` off a person merges. */
export const runCommands = (autoMerge: boolean): string[] => [
  ...["queue", "list", "create 1", "resume 1", "report 1", "advance 1 intake", "advance 1 build", "advance 1 review", "advance 1 needs-human", "intake-run 1", "build-run 1", "review-run 1", "approve-run 1", ...(autoMerge ? ["merge 1"] : []), "reconcile 1"].map((c) => `node factory/bin/job.ts ${c}`),
  "node factory/bin/gate.ts 1 ../worktrees/feat-1-x",
  "node scripts/worktree.mjs name 1",
  "node scripts/worktree.mjs create feat/1-x --no-setup",
];

/** A `*` is any text, everything else is itself. */
const glob = (pattern: string, text: string): boolean => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(text);

/**
 * Does this ask or deny rule match a Bash command that the skill runs in the background? Claude Code's syntax (code.claude.com/docs/en/permissions): the tool's name may be a glob, a
 * trailing `:*` is ` *`, and that one matches the bare command too when it is the only wildcard. A rule may also name a parameter of the tool and its value, with spaces around the colon.
 */
function matches(rule: unknown, command: string): boolean {
  const [, tool = "", inner] = /^([^()]+)(?:\((.*)\))?$/.exec(String(rule)) ?? [];
  if (!glob(tool, "Bash")) return false;
  if (inner === undefined) return true;
  const background = /^\s*run_in_background\s*:(.*)$/.exec(inner)?.[1];
  if (background !== undefined) return glob(background.trim(), "true");
  const pattern = inner.replace(/:\*$/, " *");
  return glob(pattern, command) || pattern === `${command} *`;
}

/** Without these rules an unattended `/factory run` is refused its first command after the turn that started it, and ends with exit 0 (#203). Ask and deny win over allow. */
export function checkFactoryAllow(probe: Probe, autoMerge: boolean): Finding {
  const name = "factory-allow";
  const rules = (file: string, list: "allow" | "ask" | "deny"): unknown[] => {
    const settings = parseJson(probe.read(file)) as { permissions?: Record<string, unknown> } | null | undefined;
    const found = settings?.permissions?.[list];
    return Array.isArray(found) ? found : [];
  };
  const project = ".claude/settings.json";
  const missing = FACTORY_ALLOW.filter((rule) => !rules(project, "allow").includes(rule));
  if (missing.length > 0) return fail(name, `.claude/settings.json does not allow ${missing.join(", ")}, so an unattended /factory run stops after its first step`, "add them to `permissions.allow`; a re-install does that too, but never run it in a repo made from a template that ships these files");
  const commands = runCommands(autoMerge);
  const blocking = [project, ".claude/settings.local.json"].flatMap((file) => (["ask", "deny"] as const).flatMap((list) =>
    rules(file, list).filter((rule) => commands.some((c) => matches(rule, c))).map((rule) => `${list}: ${rule} (${file})`)));
  return blocking.length === 0
    ? ok(name, ".claude/settings.json allows the factory's commands, once this folder is trusted in Claude Code")
    : fail(name, `.claude/settings.json allows the factory's commands, but these rules win over that: ${blocking.join(", ")}`, "narrow them so they leave alone the commands `/factory run` needs");
}

/** The labels install and setup create and the doctor asks for: the factory's, and the work chain's `no-diff`. */
export const wantedLabels = (config: Pick<Config, "queueLabel" | "waitingLabels">): string[] => [config.queueLabel, ...config.waitingLabels, NO_DIFF_LABEL];

/** Every wanted label exists on the repo. */
export function checkLabels(have: string[], config: Pick<Config, "queueLabel" | "waitingLabels">): Finding {
  const want = wantedLabels(config);
  const missing = want.filter((l) => !have.includes(l));
  return missing.length === 0
    ? ok("labels", `${want.join(", ")} exist`)
    : fail("labels", `missing labels: ${missing.join(", ")}`, `${SETUP} (it creates them), or create them in the repo`);
}

/** `.gitignore` lists the job directory, and git agrees. */
export function checkIgnore(probe: Probe): Finding {
  const listed = (probe.read(".gitignore") ?? "").split(/\r?\n/).some((l) => l.trim() === "factory/jobs/");
  if (!listed) return fail("gitignore", "`.gitignore` does not list factory/jobs/", `${SETUP} (it appends the line), or add \`factory/jobs/\` yourself`);
  return probe.ignored("factory/jobs/x")
    ? ok("gitignore", "factory/jobs/ is ignored")
    : fail("gitignore", "`git check-ignore` does not ignore factory/jobs/ although .gitignore lists it (a negation or a nested rule wins)", "fix the rule that un-ignores it");
}

/** GitHub must require every check the config names, by a ruleset or by classic protection. */
export function checkRequiredChecks(sources: RequiredSource[], named: string[], branch: string): Finding {
  const name = "required-checks";
  const have = [...new Set(sources.flatMap((s) => s.contexts))];
  if (named.length === 0 && have.length === 0) {
    return fail(name, `worktree.config.json names no required check and GitHub requires none on ${branch}, so every merge is refused`, "name the checks in `requiredChecks`, and require them on GitHub");
  }
  const missing = named.filter((c) => !have.includes(c));
  return missing.length === 0
    ? ok(name, `GitHub requires ${have.join(", ")} on ${branch}`)
    : fail(name, `GitHub does not require on ${branch}: ${missing.join(", ")}`, `require ${missing.join(", ")} in the branch's ruleset or protection, or correct \`requiredChecks\` in worktree.config.json (names are case-sensitive)`);
}

/** The id GitHub gives the built-in admin role as a ruleset's bypass actor. */
const ADMIN_ROLE = 5;

/** May an admin, or whoever `gh` is signed in as, merge past what this source requires? Throws when that is not shown. */
function mayBypass(gh: Probe["gh"], repo: string, branch: string, { ruleset }: RequiredSource): boolean {
  if (ruleset === null) {
    const protection = gh(`repos/${repo}/branches/${encodeURIComponent(branch)}/protection`) as { enforce_admins?: { enabled?: boolean } };
    return protection.enforce_admins?.enabled !== true;
  }
  const { bypass_actors: actors, current_user_can_bypass: own } = gh(`repos/${repo}/rulesets/${ruleset}`) as {
    bypass_actors?: Array<{ actor_type: string; actor_id: number | null }>; current_user_can_bypass?: string;
  };
  if (own !== undefined && own !== "never") return true;
  if (actors === undefined) throw new Error(`ruleset ${ruleset} does not show who may bypass it; that needs write access to it`);
  return actors.some((a) => a.actor_type === "OrganizationAdmin" || (a.actor_type === "RepositoryRole" && a.actor_id === ADMIN_ROLE));
}

/** A check is safe when one source that requires it holds for admins too. With `autoMerge` on, the factory merges with nobody watching. */
export function checkAdminBypass(gh: Probe["gh"], repo: string, branch: string, sources: RequiredSource[], autoMerge: boolean): Finding {
  const name = "admin-bypass";
  const holding = sources.filter((s) => !mayBypass(gh, repo, branch, s)).flatMap((s) => s.contexts);
  const open = [...new Set(sources.flatMap((s) => s.contexts))].filter((c) => !holding.includes(c));
  if (open.length === 0) return ok(name, `admins may not merge past the checks GitHub requires on ${branch}`);
  return (autoMerge ? fail : warn)(
    name,
    `admins may merge into ${branch} past: ${open.join(", ")}${autoMerge ? ", and autoMerge is on" : ""}`,
    "take admins off the ruleset's bypass list, or turn on \"Do not allow bypassing the above settings\" in classic protection",
  );
}

/** The chain's config, or why it cannot be used. */
export function checkChainConfig(probe: Probe): { finding: Finding; chain: ChainConfig | null } {
  const name = "worktree-config";
  try {
    return { finding: ok(name, "worktree.config.json is valid"), chain: parseConfig(parseJson(probe.read("worktree.config.json"))) };
  } catch (e) {
    return { finding: fail(name, reason(e), "correct worktree.config.json; the template's README lists its fields"), chain: null };
  }
}

/** What is in a folder; nothing for a file. Throws for one that cannot be read, which is not the same as empty. */
function within(probe: Probe, rel: string): string[] {
  try {
    return probe.list(rel);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOTDIR") return [];
    throw e;
  }
}

/** What the chain tells a change to the app from. Nothing in a repo that starts no server and no environment. */
export function checkAppPaths(probe: Probe, chain: ChainConfig): Finding[] {
  const name = "app-paths";
  const { environment, appPaths } = chain;
  const hasServers = serversOf(chain) !== null;
  if (!environment && !hasServers) return [];
  const patterns = [...(appPaths ?? []), ...(environment?.paths ?? [])];
  const unread: string[] = [];
  /** The patterns `is` holds for; one it cannot tell goes to `unread`. */
  const those = (is: (pattern: string) => boolean) => patterns.filter((pattern) => {
    try {
      return is(pattern);
    } catch (e) {
      unread.push(`could not check ${pattern}: ${reason(e)}`);
      return false;
    }
  });
  // The part of a pattern before its first `*` names a folder that has to be there with something in it; a pattern with none names a file or folder.
  const missing = those((pattern) => {
    const parts = pattern.split("/");
    const wild = parts.findIndex((p) => p.includes("*"));
    const fixed = wild === -1 ? parts : parts.slice(0, wild);
    // Each folder in turn: Windows finds one in another case, and git prints the case it has.
    return fixed.some((name, i) => !within(probe, fixed.slice(0, i).join("/") || ".").includes(name)) || (wild > 0 && within(probe, fixed.join("/")).length === 0);
  });
  // Matches the folder's own name and nothing in it.
  const folders = those((p) => !p.includes("*") && !missing.includes(p) && within(probe, p).length > 0);
  const problems = [
    ...(appPaths === null ? ["`appPaths` is not set, so every file counts as the app and a ticket that changes only scripts needs a server too"] : []),
    ...(environment && environment.paths.length === 0 ? [`\`environment.paths\` is not set, so no change is known to be one to how it is built${hasServers ? ", and a page review starts the dev servers without it: where they cannot run so, the app is down and no review of it can approve" : ""}`] : []),
    ...(missing.length > 0 ? [`these match nothing, as what they name is absent or holds no file: ${missing.join(", ")}`] : []),
    ...(folders.length > 0 ? [`these name a folder and match no file in it: ${folders.join(", ")}`] : []),
    ...new Set(unread),
  ];
  if (problems.length === 0) return [ok(name, "worktree.config.json says which files are the app")];
  const fixes = [
    ...(folders.length > 0 ? [`write ${folders.map((f) => `${f}/**`).join(", ")}`] : []),
    // Nothing is wrong with the config when all that happened is that a folder could not be read.
    ...(problems.length > new Set(unread).size ? ['set them in worktree.config.json; the template\'s README, "Which servers a ticket needs", says how'] : []),
    ...(unread.length > 0 ? ["make the folder that was not read readable, then re-run the doctor"] : []),
  ];
  return [warn(name, problems.join("; "), fixes.join("; "))];
}

/** The setting that allows each method in `repos/{owner}/{repo}`. */
const MERGE_FLAGS = { squash: "allow_squash_merge", merge: "allow_merge_commit", rebase: "allow_rebase_merge" } as const;

/** `mergeMethod` must be one the repo allows. `repo` is the body of `repos/{owner}/{repo}`. */
export function checkMergeMethod(repo: Raw, method: Config["mergeMethod"]): Finding {
  return repo[MERGE_FLAGS[method]] === true
    ? ok("merge-method", `the repo allows ${method} merges`)
    : fail("merge-method", `config.json mergeMethod is "${method}" but the repo does not allow it`, `allow ${method} merges in the repo settings, or change mergeMethod`);
}

/**
 * With a `mergeMethodCommand` a PR can land either way, so GitHub must allow both: in the repo's settings, and in the rulesets
 * on the base. `rules` is `repos/{owner}/{repo}/rules/branches/{branch}`. Linear history in classic protection is not read.
 */
export function checkMergeMethodCommand(repo: Raw, rules: Raw[], branch: string): Finding {
  const name = "merge-method";
  const lists = rules.filter((r) => r["type"] === "pull_request").map((r) => (r["parameters"] as { allowed_merge_methods?: string[] } | undefined)?.allowed_merge_methods);
  const linear = rules.some((r) => r["type"] === "required_linear_history");
  const refusals = ([["merge", "merge commits"], ["squash", "squash merges"]] as const).flatMap(([method, what]) => [
    ...(repo[MERGE_FLAGS[method]] === true ? [] : [`the repo does not allow ${what}`]),
    ...(lists.some((list) => list !== undefined && !list.includes(method)) ? [`a ruleset on ${branch} does not allow ${what}`] : []),
    ...(method === "merge" && linear ? [`a ruleset on ${branch} requires linear history, which refuses ${what}`] : []),
  ]);
  return refusals.length === 0
    ? ok(name, `the repo and the rulesets on ${branch} allow merge commits and squash merges`)
    : fail(name, `worktree.config.json has a mergeMethodCommand, which may answer merge or squash, but ${refusals.join("; ")}`, "allow both there, or take mergeMethodCommand out");
}

/**
 * Where the branch's code runs. Without it in the config every build and gate is refused, so that is a fail; a machine that is not ready
 * is a warn, because the repo can be right and the jobs run on another one.
 */
export function checkSandbox(probe: Probe, config: SandboxConfig | undefined): Finding {
  if (config === undefined) return fail("sandbox", "factory/config.json has no `sandbox`, so no build, gate or page review can start", 'add `"sandbox": { "template": "<name>:<tag>" }`; docs/build-agent.md of the template says how to make one');
  const problems = probe.sandbox(config.template);
  return problems.length === 0 ? ok("sandbox", `this machine can run jobs in ${config.template}`) : warn("sandbox", `this machine would refuse every build and gate: ${problems.join("; ")}`, "do that on the machine that runs the factory, then re-run the doctor");
}

/** Every first-cut check. A call that cannot be made (no `gh`, no origin) is a warn naming it, never a crash; with `autoMerge` on, not knowing who may bypass the checks is a fail. */
export function runDoctor(probe: Probe, config: Pick<Config, "queueLabel" | "waitingLabels" | "mergeMethod" | "autoMerge" | "sandbox">): Finding[] {
  const lock = readLock(probe);
  const { finding: packageManager, pm } = checkPackageManager(probe);
  const { finding: chainConfig, chain } = checkChainConfig(probe);
  const out: Finding[] = [checkLockBehind(probe, lock), checkChainEdited(probe, lock), checkAddenda(probe, lock), chainConfig, ...(chain === null ? [] : checkAppPaths(probe, chain)), packageManager, checkCiContract(probe.read(".github/workflows/ci.yml"), pm, chain?.requiredChecks ?? []), ...checkPackage(probe, pm), ...checkScripts(probe, pm, chain?.verify.steps ?? []), checkAutoMerge(probe, config.autoMerge), checkFactoryAllow(probe, config.autoMerge), checkSandbox(probe, config.sandbox), checkIgnore(probe)];
  const guard = (check: string, f: (repo: string) => Finding, unread = warn) => {
    if (probe.repo === null) return out.push(unread(check, "no GitHub origin, so this was not checked", "add an `origin` remote on github.com"));
    try {
      out.push(f(probe.repo));
    } catch (e) {
      out.push(unread(check, `could not read from GitHub: ${reason(e)}`, "run `gh auth status`, then re-run the doctor"));
    }
  };
  guard("labels", (repo) => checkLabels((probe.gh(`repos/${repo}/labels?per_page=100`) as Raw[]).map((l) => String(l["name"])), config));
  guard("merge-method", (repo) => {
    const settings = probe.gh(`repos/${repo}`) as Raw;
    if (chain === null || chain.mergeMethodCommand === null) return checkMergeMethod(settings, config.mergeMethod);
    return checkMergeMethodCommand(settings, probe.gh(`repos/${repo}/rules/branches/${encodeURIComponent(chain.base)}?per_page=100`) as Raw[], chain.base);
  });
  if (chain === null) return out; // which branch and which checks is what that file says; its own finding is a fail
  let read: RequiredSource[] | null = null;
  const sources = (repo: string) => (read ??= requiredSources({ get: probe.gh, pages: (route) => probe.gh(route) as unknown[] }, chain.base, repo));
  guard("required-checks", (repo) => checkRequiredChecks(sources(repo), chain.requiredChecks, chain.base));
  guard("admin-bypass", (repo) => checkAdminBypass(probe.gh, repo, chain.base, sources(repo), config.autoMerge), config.autoMerge ? fail : warn);
  return out;
}

const RANK: Record<Level, number> = { ok: 0, warn: 1, fail: 2 };
export const worst = (findings: Finding[]): Level => findings.reduce<Level>((w, f) => (RANK[f.level] > RANK[w] ? f.level : w), "ok");

/** What `install` and `doctor` exit with: a fail is 1, a warn is still 0. */
export const exitCodeOf = (findings: Finding[]): number => (worst(findings) === "fail" ? 1 : 0);

export function formatFindings(findings: Finding[]): string {
  const tag = { ok: "ok  ", warn: "warn", fail: "FAIL" } as const;
  return findings.map((f) => `${tag[f.level]} ${f.check}: ${f.message}${f.fix ? `\n       fix: ${f.fix}` : ""}`).join("\n");
}
