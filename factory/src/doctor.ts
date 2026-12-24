// The doctor: small pure checks of an installed repo. Each takes what it reads as arguments and
// returns a finding (ok, warn or fail, with the one-line fix). Nothing here writes, and nothing here
// calls the network: `gh` and the filesystem reach a check only through `Probe`, so a test hands it
// a fake. `bin/doctor.ts` builds the real probe.
import { packageManagerOf, runScript, type PackageManager } from "../../scripts/worktree/package-manager.mjs";
import { ADDENDA_DIR, addendaDrift, addendaProblems, addendumFiles } from "./addenda.ts";
import { hashText } from "./agents.ts";
import { ChecksSchema, FactoryLockSchema, type Config, type FactoryLock } from "./schemas.ts";
import { toRequiredContexts } from "./github.ts";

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

export const reason = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0] as string;

/** The lock, parsed once for the checks that read it. */
export function readLock(probe: Probe): Lock | null {
  const lock = FactoryLockSchema.safeParse(parseJson(probe.read("factory.lock.json")));
  return lock.success ? lock.data : null;
}

/** How far the installed pin is behind the template's `main`. */
export function checkLockBehind(probe: Probe, lock: Lock | null = readLock(probe)): Finding {
  const name = "lock-behind";
  if (lock === null) return fail(name, "factory.lock.json is missing or unreadable", "run the template's `node factory/bin/install.ts <this repo>`");
  const { template, sha } = lock;
  try {
    const c = probe.gh(`repos/${template}/compare/${sha}...main`) as Raw;
    const behind = Number(c["ahead_by"]);
    if (!Number.isInteger(behind)) return warn(name, `could not tell how far ${sha.slice(0, 12)} is behind ${template}`, "check the lock's sha exists in the template");
    return behind === 0
      ? ok(name, `pinned ${sha.slice(0, 12)} is the template's main`)
      : warn(name, `pinned ${sha.slice(0, 12)} is ${behind} commit(s) behind ${template} main`, "re-run the template's `node factory/bin/install.ts <this repo>`");
  } catch (e) {
    return warn(name, `could not compare the pin with ${template}: ${reason(e)}`, "run `gh auth status`, then re-run the doctor");
  }
}

/** A chain or agent file whose hash no longer matches the lock was edited locally (or is gone). */
export function checkChainEdited(probe: Probe, lock: Lock | null = readLock(probe)): Finding {
  const name = "chain-edited";
  if (lock === null) return fail(name, "factory.lock.json is missing or unreadable", "run the template's `node factory/bin/install.ts <this repo>`");
  const files: Record<string, string> = { ...lock.chain };
  for (const [f, h] of Object.entries(lock.agents ?? {})) files[`factory/agents/${f}`] = h;
  const edited: string[] = [];
  for (const [rel, hash] of Object.entries(files)) {
    const text = probe.read(rel);
    if (text === null || hashText(text) !== hash) edited.push(rel);
  }
  if (edited.length === 0) return ok(name, `${Object.keys(files).length} chain and agent file(s) match the lock`);
  const shown = edited.slice(0, 5).join(", ") + (edited.length > 5 ? `, and ${edited.length - 5} more` : "");
  return fail(name, `edited or missing against the lock: ${shown}`, "these are template-owned: revert them, or change the template and re-install");
}

/** The project's own addenda: each one usable, and exactly as it was pinned in the lock. */
export function checkAddenda(probe: Probe, lock: Lock | null = readLock(probe)): Finding {
  const name = "addenda";
  if (lock === null) return fail(name, "factory.lock.json is missing or unreadable", "run the template's `node factory/bin/install.ts <this repo>`");
  const agents = Object.keys(lock.agents ?? {}).filter((f) => f.endsWith(".agent.md")).map((f) => f.slice(0, -".agent.md".length));
  const files = addendumFiles(probe.list(ADDENDA_DIR), (f) => probe.read(`${ADDENDA_DIR}/${f}`));
  const unusable = addendaProblems(files, agents);
  if (unusable.length > 0) return fail(name, `${ADDENDA_DIR}: ${unusable.join("; ")}`, "fix or delete the file, then run `node factory/bin/agent.ts pin`");
  const drift = addendaDrift(files, lock.addenda);
  if (drift.length > 0) return fail(name, `${ADDENDA_DIR}: ${drift.join("; ")}`, "revert it, or if the change is meant run `node factory/bin/agent.ts pin` and commit the lock with it");
  const count = files.size;
  return ok(name, count === 0 ? `no project addenda in ${ADDENDA_DIR}` : `${count} project addend${count === 1 ? "um matches" : "a match"} the lock`);
}

/** The commands that belong to one package manager or another. */
const MANAGER_TOOLS = ["npm", "npx", "pnpm", "pnpx", "yarn"];

/** Which package manager the repo uses, and that its checks run no other: the builder has to run them, and is allowed only that one. */
export function checkPackageManager(probe: Probe): { finding: Finding; pm: PackageManager | null } {
  const name = "package-manager";
  let pm: PackageManager;
  try {
    pm = packageManagerOf(probe.read);
  } catch (e) {
    return { finding: fail(name, reason(e), 'name it in package.json, for example "packageManager": "pnpm@10.0.0"'), pm: null };
  }
  const checks = ChecksSchema.safeParse(parseJson(probe.read("factory/checks.json")));
  const foreign = (checks.success ? checks.data.checks : []).filter((c) =>
    c.command.split(/[&|;]+/).some((part) => {
      const tool = part.trim().split(/\s+/)[0] ?? "";
      return MANAGER_TOOLS.includes(tool) && !pm.tools.includes(tool);
    }));
  const finding = foreign.length === 0
    ? ok(name, `the repo uses ${pm.name}`)
    : fail(name, `the repo uses ${pm.name}, so the builder cannot run: ${foreign.map((c) => `${c.name} (${c.command})`).join(", ")}`, `use ${pm.name} in factory/checks.json, for example \`${runScript(pm, "test").join(" ")}\``);
  return { finding, pm };
}

/** What follows each call of `tool` in the workflow, as words. */
const callsOf = (workflow: string, tool: string): string[][] =>
  [...workflow.matchAll(new RegExp(`(?<![\\w./@-])${tool}[ \\t]+([^\\n;&|]*)`, "g"))].map((m) => (m[1] as string).replace(/["']/g, "").trim().split(/\s+/));

/** The flags of each command that is `yarn` and flags only, which installs. Whole commands, so `cache: yarn` is not one. */
const bareYarn = (workflow: string): string[][] =>
  workflow.split("\n")
    .flatMap((line) => line.replace(/^\s*(?:- +)?(?:run:)?/, "").replace(/["']/g, "").split(/[;&|]+/))
    .map((command) => command.trim().split(/\s+/))
    .filter(([tool, ...words]) => tool === "yarn" && words.every((w) => w.startsWith("-")))
    .map(([, ...words]) => words);

const positional = (words: string[]) => words.filter((w) => !w.startsWith("-"));

/** An install that fails rather than change the lockfile. */
function installsFrozen(workflow: string, pm: PackageManager): boolean {
  const calls = callsOf(workflow, pm.name);
  if (calls.some((words) => positional(words)[0] === "ci") && pm.name !== "yarn") return true;
  if (pm.name === "npm") return false;
  const frozen = (words: string[]) => !words.some((w) => /^--no-(frozen-lockfile|immutable)$/.test(w) || /^--(frozen-lockfile|immutable)=false$/.test(w))
    && (pm.ciFreezes || words.includes("--frozen-lockfile"));
  const installs = calls.filter((words) => ["install", "i"].includes(positional(words)[0] ?? ""));
  if (pm.name === "yarn") installs.push(...bareYarn(workflow));
  return installs.some(frozen) || (pm.name === "pnpm" && pnpmActionInstalls(workflow));
}

/** pnpm's own actions can run the install: `pnpm/setup` unless told not to, the older `pnpm/action-setup` when told to. */
function pnpmActionInstalls(workflow: string): boolean {
  return workflow.split(/^(?=[ \t]*- )/m).some((step) =>
    (/uses:\s*["']?pnpm\/setup@/.test(step) && !/(?<![\w-])install:\s*["']?false\b/.test(step))
    || (/uses:\s*["']?pnpm\/action-setup@/.test(step) && /run_install:[ \t]*(?!["']?(?:false|null|~))\S/.test(step)));
}

/** `run verify`, and for pnpm and yarn the short form without `run`. */
const runsVerify = (workflow: string, pm: PackageManager): boolean =>
  callsOf(workflow, pm.name).some((words) => {
    const [first, second] = positional(words);
    return (first === "run" && second === "verify") || (pm.name !== "npm" && first === "verify");
  });

/**
 * The CI workflow is the repo's own file, so it is judged from its text, not by byte equality: the
 * contract is what the chain depends on (see the README, "Steps in each installed repo").
 * @param pm the repo's package manager; null when that is not known, and its commands are then not judged
 */
export function checkCiContract(workflow: string | null, pm: PackageManager | null): Finding {
  const name = "ci-contract";
  if (workflow === null) return fail(name, ".github/workflows/ci.yml is missing", "add a workflow with a `verify` job; see the template's .github/workflows/ci.yml");
  // Comments are dropped first: the workflow's own comments name ready_for_review and the commands, and must not satisfy the contract.
  workflow = workflow.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).map((l) => l.replace(/\s+#.*$/, "")).join("\n");
  const problems: string[] = [];
  if (!/^ {2}verify:/m.test(workflow)) problems.push("no job named `verify`");
  if (!/ready_for_review/.test(workflow)) problems.push("does not run on `ready_for_review`, so marking a draft ready starts no verify");
  // Only the verify job's own block (to the next job at the same indent), and only the concurrency block's group.
  const verifyBlock = /^ {2}verify:[ \t]*\n((?: {3,}.*\n?|[ \t]*\n)*)/m.exec(workflow)?.[1] ?? "";
  const verifyIf = /^ {4}if:[ \t]*(.+)$/m.exec(verifyBlock)?.[1] ?? "";
  if (!/pull_request\.draft/.test(verifyIf)) problems.push("the `verify` job does not skip drafts (`if` has no `pull_request.draft`)");
  const concurrency = /^concurrency:[ \t]*\n((?: +.*\n?)*)/m.exec(workflow)?.[1] ?? "";
  const group = /^ +group:[ \t]*(.+)$/m.exec(concurrency)?.[1] ?? "";
  if (!/pull_request\.draft/.test(group)) problems.push("the concurrency group has no draft state, so a skipped draft run cancels the real `ready_for_review` run (#137)");
  if (pm !== null && !(installsFrozen(workflow, pm) && runsVerify(workflow, pm))) problems.push(`does not run \`${pm.install.join(" ")}\` then \`${runScript(pm, "verify").join(" ")}\``);
  return problems.length === 0
    ? ok(name, "ci.yml meets the chain's contract")
    : fail(name, problems.join("; "), `${pm?.name === "npm" ? "copy the template's .github/workflows/ci.yml, or " : ""}apply the fix named above to yours`);
}

/**
 * The checks the chain's `finish-work` waits for. A copy of `REQUIRED_CHECKS` in chain/worktree/checks.mjs,
 * which cannot be imported here (install copies factory/src, not chain/); factory/test/chain.test.ts fails
 * if the two differ. Reading the target's script instead would run its code inside a read-only command.
 */
export const CHAIN_REQUIRED_CHECKS = ["verify", "conventions"];

const SCRIPTS = { verify: "node scripts/verify.mjs", "skills:check": "node scripts/skills-vendor.mjs check", "skills:pull": "node scripts/skills-vendor.mjs pull" };

/** The `package.json` scripts the chain calls, `zod`, and the `.nvmrc` CI reads. */
export function checkPackage(probe: Probe, pm: PackageManager | null): Finding[] {
  const pkg = parseJson(probe.read("package.json")) as { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } | undefined;
  if (pkg === undefined) return [fail("package-json", "package.json is missing or unreadable", "add one with the scripts and `zod` the install printed")];
  const out: Finding[] = [];
  const missing = Object.entries(SCRIPTS).filter(([k, v]) => pkg.scripts?.[k] !== v).map(([k, v]) => `"${k}": "${v}"`);
  out.push(missing.length === 0 ? ok("package-scripts", "the chain's package.json scripts are present") : fail("package-scripts", `missing or different: ${missing.join(", ")}`, "add them to package.json `scripts`"));
  out.push(pkg.dependencies?.["zod"] !== undefined || pkg.devDependencies?.["zod"] !== undefined ? ok("zod", "zod is a dependency") : fail("zod", "zod is not a dependency", pm === null ? "add zod to package.json `dependencies`" : [...pm.add, "zod"].join(" ")));
  out.push(probe.read(".nvmrc") !== null ? ok("nvmrc", ".nvmrc is present") : fail("nvmrc", ".nvmrc is missing; CI's setup-node reads it", "add .nvmrc with Node's major (24 or later)"));
  return out;
}

/** The queue label and the waiting labels must exist on the repo. */
export function checkLabels(have: string[], config: Pick<Config, "queueLabel" | "waitingLabels">): Finding {
  const want = [config.queueLabel, ...config.waitingLabels];
  const missing = want.filter((l) => !have.includes(l));
  return missing.length === 0
    ? ok("labels", `${want.join(", ")} exist`)
    : fail("labels", `missing labels: ${missing.join(", ")}`, "re-run install (it creates them), or create them in the repo");
}

/** `.gitignore` lists the job directory, and git agrees. */
export function checkIgnore(probe: Probe): Finding {
  const listed = (probe.read(".gitignore") ?? "").split(/\r?\n/).some((l) => l.trim() === "factory/jobs/");
  if (!listed) return fail("gitignore", "`.gitignore` does not list factory/jobs/", "re-run install (it appends the line), or add `factory/jobs/` yourself");
  return probe.ignored("factory/jobs/x")
    ? ok("gitignore", "factory/jobs/ is ignored")
    : fail("gitignore", "`git check-ignore` does not ignore factory/jobs/ although .gitignore lists it (a negation or a nested rule wins)", "fix the rule that un-ignores it");
}

/** The branch ruleset must require every check the chain waits for. */
export function checkRequiredChecks(rules: Raw[], required: string[], branch: string): Finding {
  const have = toRequiredContexts(rules);
  const missing = required.filter((c) => !have.includes(c));
  return missing.length === 0
    ? ok("required-checks", `the ruleset for ${branch} requires ${required.join(", ")}`)
    : fail("required-checks", `the rules for ${branch} do not require: ${missing.join(", ")}`, `add ${missing.join(", ")} as required status check(s) in the branch ruleset`);
}

/** `mergeMethod` must be one the repo allows. `repo` is the body of `repos/{owner}/{repo}`. */
export function checkMergeMethod(repo: Raw, method: Config["mergeMethod"]): Finding {
  const flag = { squash: "allow_squash_merge", merge: "allow_merge_commit", rebase: "allow_rebase_merge" }[method];
  return repo[flag] === true
    ? ok("merge-method", `the repo allows ${method} merges`)
    : fail("merge-method", `config.json mergeMethod is "${method}" but the repo does not allow it`, `allow ${method} merges in the repo settings, or change mergeMethod`);
}

/** Every first-cut check. A call that cannot be made (no `gh`, no origin) is a warn naming it, never a crash. */
export function runDoctor(probe: Probe, config: Pick<Config, "queueLabel" | "waitingLabels" | "mergeMethod">, required: string[] = CHAIN_REQUIRED_CHECKS): Finding[] {
  const lock = readLock(probe);
  const { finding: packageManager, pm } = checkPackageManager(probe);
  const out: Finding[] = [checkLockBehind(probe, lock), checkChainEdited(probe, lock), checkAddenda(probe, lock), packageManager, checkCiContract(probe.read(".github/workflows/ci.yml"), pm), ...checkPackage(probe, pm), checkIgnore(probe)];
  const guard = (check: string, f: (repo: string) => Finding) => {
    if (probe.repo === null) return out.push(warn(check, "no GitHub origin, so this was not checked", "add an `origin` remote on github.com"));
    try {
      out.push(f(probe.repo));
    } catch (e) {
      out.push(warn(check, `could not read from GitHub: ${reason(e)}`, "run `gh auth status`, then re-run the doctor"));
    }
  };
  guard("labels", (repo) => checkLabels((probe.gh(`repos/${repo}/labels?per_page=100`) as Raw[]).map((l) => String(l["name"])), config));
  let repoBody: Raw | null = null;
  const repoFacts = (repo: string): Raw => (repoBody ??= probe.gh(`repos/${repo}`) as Raw);
  guard("merge-method", (repo) => checkMergeMethod(repoFacts(repo), config.mergeMethod));
  guard("required-checks", (repo) => {
    const branch = String(repoFacts(repo)["default_branch"]);
    return checkRequiredChecks(probe.gh(`repos/${repo}/rules/branches/${encodeURIComponent(branch)}?per_page=100`) as Raw[], required, branch);
  });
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
