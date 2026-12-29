// bin/agent: validate the pinned agents and print them in the form `claude --agents` takes.
//
//   node factory/bin/agent.ts check            validate every agent and addendum, and compare with what was pinned (factory.lock.json, and factory/addenda/addenda.lock.json)
//   node factory/bin/agent.ts json <name...>   the --agents JSON for the named agents (all, if none named), addenda included
//   node factory/bin/agent.ts pin              record the hashes of factory/addenda in factory/addenda/addenda.lock.json
//
// `check` and `pin` work on the checkout this file is in, so a branch is checked and pinned before it merges.
// `json` prints what a job would launch, which is always the main checkout's.
//
// Exit codes: 0 ok, 1 a problem, 2 usage.
import fs from "node:fs";
import path from "node:path";

import { messageOf } from "../src/attempt.ts";
import { ADDENDA_RECORD, loadProjectAgents, pinAddenda, recordedDrift } from "../src/addenda.ts";
import { agentDrift, cliAgents } from "../src/agents.ts";
import { FactoryLockSchema } from "../src/schemas.ts";
import { sayDrift } from "../src/setup-run.ts";
import { loadConfig, mainRoot } from "../src/store.ts";

const [cmd, ...names] = process.argv.slice(2);
const here = path.resolve(import.meta.dirname, "../..");

function main(): number {
  if (cmd === "check") {
    const agents = loadProjectAgents(here); // throws on the first invalid agent or addendum
    const config = loadConfig(here);
    cliAgents(agents, config); // proves every role resolves to a model
    for (const risk of ["low", "medium", "high"] as const) cliAgents(agents, config, risk); // and every reviewer tier, at each risk
    const problems: string[] = [];
    const lockFile = path.join(here, "factory.lock.json");
    if (fs.existsSync(lockFile)) {
      const lock = FactoryLockSchema.parse(JSON.parse(fs.readFileSync(lockFile, "utf8")));
      if (lock.agents) problems.push(...agentDrift(path.join(here, "factory/agents"), lock.agents));
      problems.push(...recordedDrift(here));
    }
    if (problems.length > 0) {
      console.error(`agents or addenda drifted from what was pinned:\n- ${problems.join("\n- ")}`);
      return 1;
    }
    console.log(`agents ok: ${agents.length} agent(s)${agents.length ? ` (${agents.map((a) => a.name).join(", ")})` : ""}`);
    return 0;
  }

  if (cmd === "json") {
    const root = mainRoot();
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
    const pin = pinAddenda(here);
    sayDrift("agent", pin);
    console.log(pin.files.length === 0 && !pin.changed ? "no addenda to pin" : `${pin.files.length} addenda pinned in ${ADDENDA_RECORD}${pin.changed ? "" : ", nothing changed"}`);
    return 0;
  }

  console.error("usage: agent check | agent json [name...] | agent pin");
  return 2;
}

try {
  process.exitCode = main();
} catch (e) {
  console.error(messageOf(e));
  process.exitCode = 1;
}
