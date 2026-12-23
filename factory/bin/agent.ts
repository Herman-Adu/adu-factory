// bin/agent: validate the pinned agents and print them in the form `claude --agents` takes.
//
//   node factory/bin/agent.ts check            validate every agent, and compare with factory.lock.json
//   node factory/bin/agent.ts json <name...>   the --agents JSON for the named agents (all, if none named), addenda included
//   node factory/bin/agent.ts pin              record factory/addenda in factory.lock.json, in the checkout this file is in
//
// Exit codes: 0 ok, 1 a problem, 2 usage.
import fs from "node:fs";
import path from "node:path";

import { addendaDrift, hashAddenda, loadProjectAgents, pinAddenda } from "../src/addenda.ts";
import { agentDrift, cliAgents } from "../src/agents.ts";
import { FactoryLockSchema } from "../src/schemas.ts";
import { loadConfig, mainRoot } from "../src/store.ts";

const [cmd, ...names] = process.argv.slice(2);
const root = mainRoot();
const dir = path.join(root, "factory/agents");

function main(): number {
  if (cmd === "check") {
    const agents = loadProjectAgents(root); // throws on the first invalid agent or addendum
    const config = loadConfig(root);
    cliAgents(agents, config); // proves every role resolves to a model
    for (const risk of ["low", "medium", "high"] as const) cliAgents(agents, config, risk); // and every reviewer tier, at each risk
    const problems: string[] = [];
    const lockFile = path.join(root, "factory.lock.json");
    if (fs.existsSync(lockFile)) {
      const lock = FactoryLockSchema.parse(JSON.parse(fs.readFileSync(lockFile, "utf8")));
      if (lock.agents) problems.push(...agentDrift(dir, lock.agents));
      problems.push(...addendaDrift(hashAddenda(root), lock.addenda ?? {}));
    }
    if (problems.length > 0) {
      console.error(`agents drifted from factory.lock.json:\n- ${problems.join("\n- ")}`);
      return 1;
    }
    console.log(`agents ok: ${agents.length} agent(s)${agents.length ? ` (${agents.map((a) => a.name).join(", ")})` : ""}`);
    return 0;
  }

  if (cmd === "json") {
    const all = loadProjectAgents(root);
    const picked = names.length === 0 ? all : names.map((n) => all.find((a) => a.name === n) ?? null);
    const missing = names.filter((_, i) => picked[i] === null);
    if (missing.length > 0) {
      console.error(`no such agent: ${missing.join(", ")} (have: ${all.map((a) => a.name).join(", ") || "none"})`);
      return 1;
    }
    console.log(JSON.stringify(cliAgents(picked as typeof all, loadConfig(root)), null, 2));
    return 0;
  }

  if (cmd === "pin") {
    // This checkout, not the main one: an addendum is changed on a branch, and its hash is committed with it.
    const pinned = Object.keys(pinAddenda(path.resolve(import.meta.dirname, "../..")));
    console.log(`pinned ${pinned.length} addenda in factory.lock.json${pinned.length ? ` (${pinned.join(", ")})` : ""}`);
    return 0;
  }

  console.error("usage: agent check | agent json [name...] | agent pin");
  return 2;
}

try {
  process.exitCode = main();
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
}
