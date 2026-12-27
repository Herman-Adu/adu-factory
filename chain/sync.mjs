// Generate this repo's own copy of the work chain from chain/ (the source), and
// fail when the committed copy has drifted.
//
//   node chain/sync.mjs            write scripts/, .claude/ and docs/agents/
//   node chain/sync.mjs --check    write nothing; exit 1 on any difference (CI)
//
// The template cannot pin itself (install refuses target == template, and a
// self-pin is circular), so it consumes its own chain through a generated,
// committed copy, the same pattern as the vendored skills' lock. Edit chain/,
// then run this; never edit scripts/ or .claude/skills/ by hand.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { TEMPLATE_REPO, chainFiles, normalise, render, settingsText, withChainSettings } from "../factory/src/chain-manifest.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");

// Only docs/agents starters are generated here; CLAUDE.md, AGENTS.md and worktree.config.json are this repo's own.
const GENERATED_STARTERS = /^docs\/agents\//;
// Directories sync owns outright: a file in them that sync did not make is stale.
const OWNED_DIRS = ["scripts", ".claude/skills", "docs/agents"];

/** @returns {Map<string, string>} destination -> expected text */
function expected() {
  const out = new Map();
  for (const f of chainFiles(root)) {
    if (f.kind !== "owned" && !GENERATED_STARTERS.test(f.to)) continue;
    const bytes = fs.readFileSync(path.join(root, f.from));
    out.set(f.to, f.kind === "starter" ? render(bytes, TEMPLATE_REPO) : normalise(bytes).toString("utf8"));
  }
  out.set(".claude/settings.json", settingsText(withChainSettings({})));
  return out;
}

function listUnder(rel) {
  const dir = path.join(root, rel);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listUnder(`${rel}/${e.name}`) : [`${rel}/${e.name}`]));
}

const want = expected();
const problems = [];

for (const [rel, text] of want) {
  const file = path.join(root, rel);
  const have = fs.existsSync(file) ? normalise(fs.readFileSync(file)).toString("utf8") : null;
  if (have === text) continue;
  problems.push(`${have === null ? "missing" : "changed"}: ${rel}`);
  if (!check) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}
for (const dir of OWNED_DIRS) {
  for (const rel of listUnder(dir)) {
    if (want.has(rel)) continue;
    problems.push(`stale: ${rel}`);
    if (!check) fs.rmSync(path.join(root, rel));
  }
}

if (check && problems.length > 0) {
  console.error(`The generated chain copy has drifted from chain/:\n${problems.map((p) => `  - ${p}`).join("\n")}\n\nEdit chain/, then run: npm run chain:sync`);
  process.exit(1);
}
console.log(check ? `chain: ${want.size} generated files match chain/` : `chain: ${want.size} files in sync (${problems.length} written or removed)`);
