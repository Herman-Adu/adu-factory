// bin/install <target-repo> [--dry-run] [--accept <path>]... [--accept-check <name>]...
// Copy the spine into a project and pin the template SHA.
//
// --dry-run       write nothing: list what would be added, replaced, removed and kept, and what would stop the install (exit 1).
// --accept        replace this one file, or this one skill folder, although its text was never shipped (src/install-plan.ts).
// --accept-check  this required check is reported by something other than a workflow of the repo.
//
// Everything that can stop the install is looked at before anything is written.
//
// Refreshed, unless a file holds an edit nobody accepted: factory/src, factory/bin, factory/dashboard, and the work chain (scripts/, the station skills and Matt's pinned set in .claude/skills,
// the Stop hook in .claude/settings.json), each file hashed in the lock.
// Never overwritten if present: factory/config.json, checks.json,
// .github/workflows/conventions.yml (a project often has its own; the template's is
// written only when there is none), worktree.config.json (they are the project's own).
// Upgraded only while the project has not edited them: CLAUDE.md, AGENTS.md, docs/agents/*. An edited one is
// kept, and named while it may be behind the template; a deleted one stays deleted (src/chain.ts).
// Removed: what the factory had before it ran on the chain's worktree engine, its own engine files and
// factory/worktree.json. That one stops the install instead while it says something worktree.config.json does not.
// Never written: factory/addenda, what the project adds to an agent's prompt; each file is hashed in the lock.
// Writes factory.lock.json with the template's commit. The copy is all-or-nothing: if it
// fails partway, every path it touched is restored and the old lock stays.
//
// The target needs `zod` as a dependency and a clean template checkout is
// required, so the pinned SHA describes exactly what was copied.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { z } from "zod";

import { ADDENDA_DIR, addendaDrift, assertAddenda, hashAddenda, readAddenda } from "../src/addenda.ts";
import { assertRegularPath, hashText, installAgents, loadAgents, lstatOrNull } from "../src/agents.ts";
import { applyChain, planChain, templateHistory, type ChainPlan } from "../src/chain.ts";
import { CHAIN_SCRIPTS, exitCodeOf, formatFindings, reason, unreportedChecks } from "../src/doctor.ts";
import { diagnose, ghGet, realProbe } from "../src/doctor-run.ts";
import { acceptedPath, leftBehind, ownedFiles, planOwned, realHistories, unusableAccepts } from "../src/install-plan.ts";
import { setupTarget } from "../src/setup.ts";
import { installClaudeVerdict } from "../src/claude-version.ts";
import { ChecksSchema, ConfigSchema, FactoryLockSchema, type FactoryLock } from "../src/schemas.ts";
import { configVersionProblem, loadConfig } from "../src/store.ts";
import { RollbackFailed, allOrNothing } from "../src/transaction.ts";
import { WORKTREE_JSON, retireWorktreeJson, type Retirement } from "../src/worktree-json.ts";
import { parseConfig, readConfig, type ChainConfig } from "../../scripts/worktree/config.mjs";
import { readPackageManager, runScript, type PackageManager } from "../../scripts/worktree/package-manager.mjs";
import { checksStarter, configStarter, readDependencies, readScripts, worktreeConfigStarter } from "../src/starters.ts";
import { chainFiles, factoryFiles, repoOfRemote, shippedBefore } from "../src/chain-manifest.mjs";

const CONVENTIONS = ".github/workflows/conventions.yml";
const LOCK = "factory.lock.json";
const CHECKS = "factory/checks.json";
const SETTINGS = ".claude/settings.json";

const template = path.resolve(import.meta.dirname, "../..");

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function fail(msg: string): never {
  console.error(`install: ${msg}`);
  process.exit(1);
}

const USAGE = "usage: install <target-repo> [--dry-run] [--accept <file or skill folder>]... [--accept-check <check name>]...";

function readArgs() {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { "dry-run": { type: "boolean", default: false }, accept: { type: "string", multiple: true, default: [] }, "accept-check": { type: "string", multiple: true, default: [] } },
    });
    if (positionals.length !== 1) throw new Error(positionals.length === 0 ? "no target repo given" : `one target repo, not ${positionals.length}`);
    return { target: path.resolve(positionals[0] as string), dryRun: values["dry-run"], accept: values.accept.map(acceptedPath), acceptChecks: values["accept-check"] };
  } catch (e) {
    fail(`${(e as Error).message}\n${USAGE}`);
  }
}
const { target, dryRun, accept, acceptChecks } = readArgs();
if (!fs.existsSync(path.join(target, ".git"))) fail(`${target} is not a git repository`);
if (target === template) fail("the target is the template itself");
if (git(template, "status", "--porcelain")) fail("the template has uncommitted changes; commit first so the pinned SHA is true");

// The launch flags are version-gated. Refuse an older Claude Code before copying
// anything. A missing `claude` only warns: install copies files, and CI may not
// have the CLI, but the factory cannot launch an agent without it.
let claudeOutput: string | null = null;
try {
  // Constant arguments; the shell is only for Windows, where an npm install is claude.cmd.
  claudeOutput = execFileSync("claude", ["--version"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: process.platform === "win32",
  });
} catch {
  claudeOutput = null;
}
{
  const verdict = installClaudeVerdict(claudeOutput);
  if (verdict.fail) fail(verdict.fail);
  if (verdict.warn) console.warn(`install: warning: ${verdict.warn}`);
  if (verdict.info) console.log(`install: ${verdict.info}`);
}

const sha = git(template, "rev-parse", "HEAD");

// config.json is the project's own and never overwritten, but the spine being copied needs
// the current schemaVersion. Refuse before copying anything, so a project is never left
// with a spine that cannot read its own config.
// Collected, not fatal here: the dry run still lists the rest, and an install names all that is wrong at once.
const configProblems: string[] = [];
const configProblem = configVersionProblem(path.join(target, "factory/config.json"));
if (configProblem !== null) configProblems.push(configProblem);
for (const [rel, schema] of [["factory/config.json", ConfigSchema], [CHECKS, ChecksSchema]] as const) {
  const file = path.join(target, rel);
  if (!fs.existsSync(file) || (schema === ConfigSchema && configProblem !== null)) continue;
  try {
    const read = schema.safeParse(JSON.parse(fs.readFileSync(file, "utf8")));
    if (!read.success) throw new Error(`\n${z.prettifyError(read.error)}`);
  } catch (e) {
    configProblems.push(`${file} is kept, and the new scripts cannot read it: ${(e as Error).message}\nFix it and re-run`);
  }
}

// The starters, the doctor and the builder follow the repo's package manager, so a repo that does not tell is refused too.
let pm: PackageManager;
try {
  pm = readPackageManager(target);
} catch (e) {
  fail(`${(e as Error).message}, and re-run; nothing was changed.`);
}

const CONFIG = "worktree.config.json";

const scripts = readScripts(target);

/**
 * The same refusals for worktree.config.json: the engine being copied rejects a key it does not know, and the
 * retired factory/worktree.json may hold settings that are nowhere else. `retirement` is null when there is nothing to retire or it may not be, `config` when it cannot be read.
 */
function checkWorktreeConfig(project: string): { retirement: Retirement | null; config: ChainConfig | null } {
  const own = path.join(project, CONFIG);
  const hasOwn = fs.existsSync(own);
  const file = hasOwn ? own : path.join(template, "chain/templates", CONFIG);
  let config: ChainConfig;
  try {
    config = hasOwn ? readConfig(file) : parseConfig(JSON.parse(worktreeConfigStarter(fs.readFileSync(file, "utf8"), pm, scripts)));
  } catch (e) {
    configProblems.push(`${(e as Error).message}. Fix ${file} and re-run`);
    return { retirement: null, config: null };
  }
  const old = path.join(project, WORKTREE_JSON);
  if (!fs.existsSync(old)) return { retirement: null, config };
  const found = retireWorktreeJson(fs.readFileSync(old, "utf8"), config);
  if (!found.remove) {
    configProblems.push(`${WORKTREE_JSON} is retired, ${CONFIG} is the only worktree config now, and the two differ${hasOwn ? "" : ` (this repo has no ${CONFIG}, so it was compared with the one install writes)`}:\n- ${found.differences.join("\n- ")}\nPut what still applies in ${CONFIG}, delete ${WORKTREE_JSON}, and re-run`);
    return { retirement: null, config };
  }
  return { retirement: found, config };
}
const { retirement, config: chainConfig } = checkWorktreeConfig(target);

const refreshed = ["factory/src", "factory/bin", "factory/dashboard"];
const keepIfPresent = ["factory/config.json", CHECKS, CONVENTIONS];
/** Shipped before the factory ran on the chain's engine. They would not even load now, and the copy below deletes nothing. */
const RETIRED = ["factory/bin/worktree.ts", "factory/src/worktree.ts", "factory/src/sweep.ts"];

// Everything copied must be real files in the pinned commit: a symlink would be copied
// as a link (or followed) and bring in content the SHA below does not describe. That
// includes the starter files (checks.json supplies shell commands) and every parent
// directory on the way down, not just the leaf.
// The refreshed paths are required (a missing one must fail here, before anything is
// replaced); the starters and the agents directory are optional.
for (const rel of refreshed) assertRegularPath(template, rel, { required: true });
for (const rel of [...keepIfPresent, "factory/agents"]) assertRegularPath(template, rel);
// The conventions workflow is only copied when absent, but a missing template one is still a broken template.
assertRegularPath(template, CONVENTIONS, { required: true });

// A symlink at a path the install replaces would carry the delete-and-recreate (and any
// rollback) out of the target, so refuse it here, before anything is touched.
for (const rel of [...refreshed, ...factoryFiles(template), ...keepIfPresent, WORKTREE_JSON, "factory/agents", LOCK]) {
  let cur = target;
  for (const part of rel.split("/")) {
    cur = path.join(cur, part);
    const st = lstatOrNull(cur);
    if (st === null) break;
    if (st.isSymbolicLink()) fail(`${cur} is a symlink; the install writes real files inside the target only. Replace it with a real directory or file and re-run`);
  }
}

// A project addendum these agents cannot take (its agent was dropped or renamed) would stop every run, so
// refuse it here, before anything is touched.
try {
  assertAddenda(target, loadAgents(path.join(template, "factory/agents")).map((a) => a.name));
} catch (e) {
  fail((e as Error).message);
}

// The previous lock says which files an earlier install shipped, so a skill the template
// dropped is removed rather than left behind.
let previous: FactoryLock | undefined;
try {
  previous = FactoryLockSchema.parse(JSON.parse(fs.readFileSync(path.join(target, LOCK), "utf8")));
} catch (e) {
  // No lock, or one from before the chain existed, is normal. A lock that is there but
  // unreadable means orphaned files cannot be found, so say so instead of hiding it.
  if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.warn("install: warning: factory.lock.json could not be read, so files an earlier install shipped will not be cleaned up, and edited starters are told apart by the template's history alone, and a starter the project deleted is written again");
}
let remote: string | null = null;
try {
  remote = repoOfRemote(git(target, "remote", "get-url", "origin"));
} catch {
  // No origin: `starterRepo` falls back.
}

// Everything the copy below may create, replace or delete. A path the lock names that
// leaves the target is ignored here, as installChain ignores it.
const inside = (rel: string) => !path.isAbsolute(rel) && !path.relative(target, path.resolve(target, rel)).split(path.sep).includes("..");
const touched = [
  ...refreshed, ...keepIfPresent, WORKTREE_JSON, "factory/agents", SETTINGS, LOCK,
  ...chainFiles(template).map((f) => f.to),
  ...Object.keys(shippedBefore(previous ?? {})).filter(inside),
];

/** The starters of the factory, as they would be written: proposed from what the repo has. */
const starters: Record<string, string> = Object.fromEntries(keepIfPresent.filter((rel) => !fs.existsSync(path.join(target, rel))).map((rel) => {
  const text = fs.readFileSync(path.join(template, rel), "utf8");
  if (rel === CHECKS) return [rel, checksStarter(text, pm, scripts)];
  return [rel, rel === CONVENTIONS ? text : configStarter(text, readDependencies(target))];
}));

// What would change, decided in full before the first write.
const histories = realHistories(template);
const files = ownedFiles(template);
let chain: ChainPlan;
let owned: ReturnType<typeof planOwned>;
let leftovers: string[];
try {
  chain = planChain(template, target, previous, remote, (from) => templateHistory(template, from), pm);
  owned = planOwned({ target, files, retired: RETIRED, lock: previous, histories, accept });
  leftovers = leftBehind(target, files, [...chain.removed, ...owned.removed, ...owned.accepted, ...owned.stopped]);
} catch (e) {
  fail(`${(e as Error).message}. Nothing was changed.`);
}
const taken = Object.entries(CHAIN_SCRIPTS).filter(([name, command]) => scripts[name] !== undefined && scripts[name] !== command).map(([name]) => `"${name}" is now "${scripts[name]}", and the chain needs "${CHAIN_SCRIPTS[name]}"`);

/** Everything that stops this install, each with what to do about it. */
function blockers(): string[] {
  const out = [...configProblems];
  const unusable = unusableAccepts(accept, files, owned);
  if (unusable.length > 0) out.push(`--accept takes one file this install replaces, or one skill folder of it, and these are neither: ${unusable.join(", ")}`);
  if (owned.stopped.length > 0) {
    const from = new Map(files.map((f) => [f.to, f.from]));
    const lines = owned.stopped.map((rel) => {
      const source = from.get(rel);
      const compare = source === undefined ? "the template no longer has it, so it would be removed" : `git diff --no-index "${path.join(target, rel)}" "${path.join(template, source)}"`;
      return `  ${rel}\n    ${compare}`;
    });
    out.push(`these files are the template's to write, but hold a text it never shipped, so replacing them would lose an edit:\n${lines.join("\n")}\n`
      + "An edit worth keeping goes into the template, or becomes a skill of its own under another name. Then accept each one by name: --accept <file>, or --accept .claude/skills/<skill> for a whole skill.");
    if (owned.unchecked.length > 0) out.push(`the history of the vendored skills could not be read from GitHub, so some of those may only be an older version, not an edit: ${owned.unchecked.join(", ")}. Re-run when it can be reached`);
    if (git(template, "rev-parse", "--is-shallow-repository") === "true") out.push("the template is a shallow clone, so an older version of ours may be taken for an edit: run `git fetch --unshallow` in it and re-run");
  }
  // With no workflow of its own yet, there is no job name to compare: the doctor says that CI is missing.
  const dir = path.join(target, ".github/workflows");
  const workflows = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => `.github/workflows/${f}`) : [];
  if (chainConfig !== null && workflows.some((f) => f !== CONVENTIONS)) {
    const texts = [...workflows.map((f) => fs.readFileSync(path.join(target, f), "utf8")), ...(starters[CONVENTIONS] === undefined ? [] : [starters[CONVENTIONS]])];
    const { missing, reported } = unreportedChecks(texts, chainConfig.requiredChecks.filter((c) => !acceptChecks.includes(c)));
    if (missing.length > 0) {
      out.push(`\`finish\` would wait for checks no workflow here reports: ${missing.join(", ")}. The jobs here report: ${reported.join(", ") || "none"}. Rename the job, or name yours in \`requiredChecks\` in ${CONFIG}${chain.config === "written" ? " (save the one the dry run proposes, and edit it)" : ""}. If something else reports it: --accept-check <name>`);
    }
  }
  return out;
}
const blocked = blockers();

const listed = (title: string, items: string[]) => { if (items.length > 0) console.log(`\n${title} (${items.length}):\n${items.map((i) => `  ${i}`).join("\n")}`); };
/** Named on every install: nothing here changes them, and each may contradict what was installed. */
function printLeftovers(): void {
  listed("left behind by earlier stations or engine code; the install does not touch them, so delete each one nothing else uses", leftovers);
  listed("package.json scripts whose name the chain needs; move what they do to another name", taken);
}

if (dryRun) {
  const { starters: docs } = chain;
  console.log(`install: dry run for ${target}, nothing is written`);
  listed("added", [...owned.added, ...docs.written, ...Object.keys(starters), ...(chain.config === "written" ? [CONFIG] : []), ...(chain.settings === "written" ? [SETTINGS] : []), ...(fs.existsSync(path.join(target, LOCK)) ? [] : [LOCK])]);
  listed("replaced: differs from the template, and is an older version of it or of the upstream skill", [...owned.replaced, ...docs.updated]);
  listed("replaced or removed because you accepted it", owned.accepted);
  listed("changed", [...(chain.settings === "merged" ? [`${SETTINGS} (the Stop hook is added)`] : []), ...(fs.existsSync(path.join(target, LOCK)) ? [LOCK] : [])]);
  listed("removed", [...chain.removed, ...owned.removed, ...(retirement === null ? [] : [WORKTREE_JSON])]);
  listed("kept, the project's own", [
    ...[...keepIfPresent.filter((rel) => starters[rel] === undefined), ...(chain.config === "kept" ? [CONFIG] : []), ...docs.kept],
    ...docs.stale.map((s) => `${s.to} (may be stale: compare it with the template's ${s.from})`),
    ...docs.deleted.map((rel) => `${rel} (deleted by the project, and left so)`),
  ]);
  console.log(`\nalready the template's text: ${owned.unchanged.length + docs.current.length} file(s)`);
  for (const w of chain.warnings) console.log(`warning: ${w}`);
  printLeftovers();
  for (const [rel, text] of Object.entries({ ...starters, ...(chain.config === "written" ? { [CONFIG]: chain.writes.get(CONFIG) as string } : {}) })) {
    if (rel !== CONVENTIONS) console.log(`\nproposed ${rel}, from what this repo has. To change it, save your own there before you install:\n${text.trimEnd()}`);
  }
  if (chainConfig === null && chain.config === "kept") {
    console.log(`\nproposed in place of the ${CONFIG} the new scripts cannot read; bring over the settings that still apply:\n${worktreeConfigStarter(fs.readFileSync(path.join(template, "chain/templates", CONFIG), "utf8"), pm, scripts).trimEnd()}`);
  }
  console.log("\nThe install also lists factory/jobs/ in .gitignore and creates the queue and waiting labels on GitHub, where missing.");
}
if (blocked.length > 0) fail(`${dryRun ? "the install would stop" : "stopped, nothing was changed"}:\n${blocked.map((b) => `- ${b}`).join("\n")}${dryRun ? "" : "\nSee everything it would do: add --dry-run"}`);
if (dryRun) process.exit(0);

try {
  allOrNothing(target, touched, () => {
    for (const rel of refreshed) {
      const from = path.join(template, rel);
      const to = path.join(target, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.cpSync(from, to, { recursive: true, force: true });
      console.log(`install: wrote ${rel}`);
    }
    for (const rel of RETIRED) {
      if (!fs.existsSync(path.join(target, rel))) continue;
      fs.rmSync(path.join(target, rel));
      console.log(`install: removed ${rel} (the factory runs on scripts/worktree.mjs now)`);
    }
    if (retirement !== null) {
      fs.rmSync(path.join(target, WORKTREE_JSON));
      console.log(`install: removed ${WORKTREE_JSON} (${CONFIG} is the only worktree config now)`);
      for (const d of retirement.differences) console.warn(`install: warning: the ${WORKTREE_JSON} starter no longer applies to the factory's worktrees: ${d}. Set it there if this project needs it`);
    }
    for (const rel of keepIfPresent) {
      const to = path.join(target, rel);
      if (fs.existsSync(to)) {
        console.log(`install: kept ${rel} (the project's own)`);
        continue;
      }
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, starters[rel] as string);
      console.log(`install: wrote ${rel} (starter, edit it for this project)`);
    }

    // Agents are template-owned data: replace the directory (so a deleted agent cannot
    // linger) and record a hash per file in the lock, so a local edit shows as drift.
    const agents = installAgents(path.join(template, "factory/agents"), path.join(target, "factory/agents"));
    console.log(`install: wrote factory/agents (${Object.keys(agents).length} file(s), hashed in the lock)`);

    // The project's own addenda are only hashed. Pinning one that changed is said out loud, so an edit
    // nobody meant is not accepted in silence.
    const addenda = hashAddenda(target);
    for (const d of addendaDrift(readAddenda(target), previous?.addenda)) console.log(`install: re-pinned ${ADDENDA_DIR}: ${d}`);
    console.log(Object.keys(addenda).length > 0
      ? `install: kept ${ADDENDA_DIR} (the project's own, ${Object.keys(addenda).length} file(s), hashed in the lock)`
      : `install: no ${ADDENDA_DIR}: to name changes this project never wants merged without a person, see factory/agents/README.md, "Project addenda"`);

    applyChain(target, chain);
    if (owned.accepted.length > 0) console.log(`install: replaced or removed as accepted: ${owned.accepted.join(", ")}`);
    console.log(`install: wrote the work chain (${Object.keys(chain.files).length} file(s), hashed in the lock)`);
    for (const rel of chain.starters.written) console.log(`install: wrote ${rel} (starter, edit it for this project)`);
    for (const rel of chain.starters.updated) console.log(`install: updated ${rel} (a starter as the template once shipped it, so with no edits of this project)`);
    for (const rel of chain.starters.current) console.log(`install: ${rel} is already the template's text`);
    for (const rel of chain.starters.kept) console.log(`install: kept ${rel} (the project's own${chain.starterLock[rel]?.named ? ", edited since it was named as possibly stale" : ""})`);
    for (const rel of chain.starters.deleted) console.log(`install: left ${rel} deleted, as the project has it (the template still ships it)`);
    for (const s of chain.starters.stale) {
      const why = s.since === null ? "it differs from the template's text and no install has on record what it started from" : "the template's text has changed since the version it was last known to be in line with (an empty diff means only this repo's name changed, or the template took a change back: check the file does not still hold it)";
      const compare = s.since === null
        ? `git diff --no-index "${path.join(target, s.to)}" "${path.join(template, s.from)}"`
        : `git -C "${template}" diff ${s.since} ${sha} -- ${s.from}`;
      console.warn(`install: warning: ${s.to} may be stale: kept as the project's own, but ${why}. Bring over what applies: ${compare}`);
    }
    console.log(chain.config === "written" ? "install: wrote worktree.config.json (settings, edit them for this project)" : "install: kept worktree.config.json (the project's own)");
    for (const rel of chain.removed) console.log(`install: removed ${rel} (no longer shipped)`);
    for (const w of chain.warnings) console.warn(`install: warning: ${w}`);
    if (chain.settings !== "unchanged") console.log(`install: ${chain.settings} the Stop hook in .claude/settings.json`);

    const lock = { schemaVersion: 1, template: "Herman-Adu/adu-factory", sha, installedAt: new Date().toISOString(), agents, addenda, chain: chain.files, factory: Object.fromEntries(files.filter((f) => refreshed.some((dir) => f.to.startsWith(`${dir}/`))).map((f) => [f.to, hashText(f.text)])), starters: chain.starterLock, repo: chain.repo };
    fs.writeFileSync(path.join(target, LOCK), `${JSON.stringify(lock, null, 2)}\n`);
    console.log(`install: pinned ${sha.slice(0, 12)} in factory.lock.json`);
  });
} catch (e) {
  fail(e instanceof RollbackFailed ? e.message : `${(e as Error).message}. Nothing was changed, fix the cause and re-run.`);
}
// Setup: the only writes after the copy, each safe to repeat. A second install adds nothing here.
{
  const config = loadConfig(target);
  const setup = setupTarget(target, [config.queueLabel, ...config.waitingLabels], remote === null ? null : {
    labels: () => (ghGet(target, `repos/${remote}/labels?per_page=100`) as Array<Record<string, unknown>>).map((l) => String(l["name"])),
    create: (name) => { execFileSync("gh", ["api", "-X", "POST", `repos/${remote}/labels`, "-f", `name=${name}`], { cwd: target, stdio: ["ignore", "pipe", "pipe"] }); },
  });
  console.log(setup.gitignoreAdded.length > 0 ? `install: added ${setup.gitignoreAdded.join(", ")} to .gitignore` : "install: .gitignore already lists factory/jobs/");
  if (setup.labelsCreated === null) console.warn(`install: warning: labels were not set up (${setup.labelsError}); the doctor below says what is missing`);
  else console.log(setup.labelsCreated.length > 0 ? `install: created the label(s) ${setup.labelsCreated.join(", ")}` : "install: the queue and waiting labels already exist");
}

printLeftovers();

console.log("\ninstall: next, add `zod` to the target's dependencies and run its Node on the .nvmrc major.");
console.log('install: the chain also needs these package.json scripts: "verify": "node scripts/verify.mjs", "skills:check": "node scripts/skills-vendor.mjs check", "skills:pull": "node scripts/skills-vendor.mjs pull"; list the verify steps in worktree.config.json.');
console.log(`install: then, or the chain will not work: (1) the CI job, named as \`requiredChecks\` in worktree.config.json says (\`verify\` by default), skips drafts, runs on \`ready_for_review\` and runs \`${pm.install.join(" ")}\` then \`${runScript(pm, "verify").join(" ")}\`; (2) the branch ruleset has Copilot review of draft pull requests turned on; (3) each file named above as possibly stale is brought into line with the template. Details: the template's README, "Steps in each installed repo".`);

// The doctor ends the install: a broken install says so, and the files stay (the copy is already atomic).
console.log("\ninstall: doctor");
let code = 1;
try {
  const findings = diagnose(target, realProbe(target));
  console.log(formatFindings(findings));
  code = exitCodeOf(findings);
} catch (e) {
  console.error(`install: the doctor could not run: ${reason(e)}`);
}
if (code !== 0) {
  console.error("install: the files are installed, but the doctor found a FAIL above. Fix it and run `node factory/bin/doctor.ts` in the target.");
  process.exitCode = code;
}
