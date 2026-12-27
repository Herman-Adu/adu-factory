// What the work chain ships, and where each file lands in a repo that has it.
//
// Lives in factory/src because install copies that directory into a target and never chain/.
// What factory/ imports must be there in an installed repo: another file of factory/, or an owned
// chain file at the place it ships to (`scripts/worktree/*.mjs`, with a `.d.mts` for its types).
// The template has those as its generated copy, so the import path is the same in both, and there
// is one worktree engine. This file imports neither: sync generates scripts/ from it, so it has to
// load while scripts/ is missing or broken.
//
// One list, two consumers: chain/sync.mjs generates the template's own copy from
// it and CI fails on drift; factory/bin/install.ts copies it into a target and
// hashes it in factory.lock.json. Plain JS with no dependencies, so both can
// import it. Tests (`*.test.mjs`) and what only they use (`test-*.mjs`, `fake-*.mjs`) never ship: they
// belong to the template's own CI. Those helpers lie directly in chain/, where only the files named below ship.
//
//   chain/worktree.mjs, worktree/*   -> scripts/worktree.mjs, scripts/worktree/*
//   chain/verify.mjs, rungs-stop-hook.mjs, skills-vendor.mjs -> scripts/
//   chain/skills/<station>/          -> .claude/skills/<station>/
//   chain/vendor/skills/**           -> .claude/skills/**   (Matt's set, vendor.lock.json, licence)
//   chain/docs-agents/*              -> docs/agents/*       (starter)
//   chain/templates/*                -> CLAUDE.md, AGENTS.md (starter), worktree.config.json (config)
import fs from "node:fs";
import path from "node:path";

export const TEMPLATE_REPO = "Herman-Adu/adu-factory";

/** Skills the template authors (the four work-chain stations, and the factory orchestrator); the vendored set sits beside them in .claude/skills. */
export const STATIONS = ["start-work", "make-pr", "resolve-review-suggestions", "finish-work", "factory"];

const isShipped = (name) => !name.endsWith(".test.mjs");

function walk(root, rel) {
  const dir = path.join(root, rel);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const next = `${rel}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walk(root, next));
    else if (entry.isFile() && isShipped(entry.name)) out.push(next);
    // A symlink is neither: it is skipped here and refused by the installer's path check.
  }
  return out;
}

/**
 * Every file the chain owns. `owned` files are replaced on install and generated
 * by sync; `starter` files are the project's to edit, so install upgrades one only
 * while it is untouched; `config` files are written only where absent. A starter holds no
 * repo name: in a repo that is itself a template it is passed on to other repos.
 * @param {string} root the template checkout
 * @returns {{ from: string, to: string, kind: "owned" | "starter" | "config" }[]}
 */
export function chainFiles(root) {
  const files = [];
  const owned = (from, to) => files.push({ from, to, kind: "owned" });
  const starter = (from, to) => files.push({ from, to, kind: "starter" });

  for (const f of ["worktree.mjs", "verify.mjs", "rungs-stop-hook.mjs", "skills-vendor.mjs"]) owned(`chain/${f}`, `scripts/${f}`);
  for (const f of walk(root, "chain/worktree")) owned(f, f.replace(/^chain\//, "scripts/"));
  for (const s of STATIONS) for (const f of walk(root, `chain/skills/${s}`)) owned(f, f.replace(/^chain\/skills\//, ".claude/skills/"));
  for (const f of walk(root, "chain/vendor/skills")) owned(f, f.replace(/^chain\/vendor\/skills\//, ".claude/skills/"));
  for (const f of walk(root, "chain/docs-agents")) starter(f, f.replace(/^chain\/docs-agents\//, "docs/agents/"));
  starter("chain/templates/CLAUDE.md", "CLAUDE.md");
  starter("chain/templates/AGENTS.md", "AGENTS.md");
  files.push({ from: "chain/templates/worktree.config.json", to: "worktree.config.json", kind: "config" });
  return files;
}

/** The directories of the factory's own code. */
export const FACTORY_DIRS = ["factory/src", "factory/bin", "factory/dashboard"];

/**
 * The factory's own code, which lands where it lies here. Agents are apart: install replaces that directory whole.
 * @param {string} root the template checkout
 * @returns {string[]}
 */
export const factoryFiles = (root) => FACTORY_DIRS.flatMap((dir) => walk(root, dir));

/** The Stop hook that refuses a station turn without the rung block. */
export const STOP_HOOK_COMMAND = 'node "$CLAUDE_PROJECT_DIR/scripts/rungs-stop-hook.mjs"';

/**
 * The commands `/factory` runs, allowed for the whole session. The skill's own `allowed-tools` names the same
 * ones, but that grant ends with the turn that invoked it, and `/factory run` goes on in later turns (#203). Of the worktree engine
 * only `name` and `create`: among its others are commands that merge a PR, waive a review or remove a worktree. `job.ts` is allowed
 * whole, `merge` and `reject` too: a run needs the one and talk mode the other. The spine's own guards refuse an illegal move, not this list.
 */
export const FACTORY_ALLOW = [
  "Bash(node factory/bin/job.ts:*)",
  "Bash(node factory/bin/gate.ts:*)",
  "Bash(node scripts/worktree.mjs name:*)",
  "Bash(node scripts/worktree.mjs create:*)",
];

/**
 * Add the Stop hook and the factory's allow rules to a settings object, keeping everything else the project
 * set. Idempotent: a second call returns an equal object.
 * @param {Record<string, any>} settings
 */
export function withChainSettings(settings) {
  const next = structuredClone(settings);
  next.hooks ??= {};
  next.hooks.Stop ??= [];
  const present = next.hooks.Stop.some((g) => (g.hooks ?? []).some((h) => h.command === STOP_HOOK_COMMAND));
  if (!present) next.hooks.Stop.push({ hooks: [{ type: "command", command: STOP_HOOK_COMMAND }] });
  next.permissions ??= {};
  next.permissions.allow ??= [];
  next.permissions.allow.push(...FACTORY_ALLOW.filter((rule) => !next.permissions.allow.includes(rule)));
  return next;
}

export const settingsText = (settings) => `${JSON.stringify(settings, null, 2)}\n`;

/** Bytes as a text file compares across platforms: CRLF read as LF. */
export const normalise = (buf) => Buffer.from(buf.toString("utf8").replace(/\r\n/g, "\n"));

/** What `{{repo}}` becomes in a target with no GitHub origin. */
const REPO_PLACEHOLDER = "<owner>/<repo>";

/** `owner/name` from a git remote URL, or null. */
export function repoOfRemote(url) {
  const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

/**
 * Every file of the chain and of the factory's code a lock says was installed, path to the sha256 it has while unedited. A starter with
 * no text on record gets "", which matches no file, so it counts as edited.
 */
export const shippedBefore = (lock) => ({
  ...lock.chain,
  ...lock.factory,
  ...Object.fromEntries(Object.entries(lock.starters ?? {}).map(([rel, s]) => [rel, s.text ?? ""])),
});

/** The name a `{{repo}}` in a starter is filled with (see render): the origin's, else the one the last install used, else null. */
export const starterRepo = (origin, last) => origin ?? last ?? null;

/**
 * The text a file gets at its destination. No `repo` leaves `{{repo}}` alone; null fills in the placeholder.
 * No starter holds `{{repo}}` now, but older ones did: filling it in is how install recognises an
 * untouched copy of one when the lock has no hash for it.
 */
export function render(buf, repo) {
  const text = normalise(buf).toString("utf8");
  return repo === undefined ? text : text.replaceAll("{{repo}}", repo ?? REPO_PLACEHOLDER);
}
