// bin/intake-suite: the live intake suite. Runs each fixture against the real model, on demand.
// It spends money and is never run in CI.
//
//   node factory/bin/intake-suite.ts [--runs 5] [--only <fixture>] [--json <out.json>]
//
// Exit 0 when every run completed, whatever the pass rates (the gate is a recorded decision, see
// docs/intake-suite.md); 1 on a launch problem; 2 on usage.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { messageOf } from "../src/attempt.ts";
import { hashAgentsDir, loadAgents } from "../src/agents.ts";
import { agentsJson, intakeArgs, intakePrompt, lastResult, scoreRun, summarise, type Expect, type RunScore } from "../src/intake-launch.ts";
import { writeAgentInput } from "../src/intake-result.ts";
import type { IssueFacts } from "../src/intake.ts";
import { launchAgent } from "../src/launch.ts";
import { loadConfig } from "../src/store.ts";

/** A run that outlives this is killed and scored as a rejected run. */
const RUN_TIMEOUT_MS = 300_000;

interface Fixture { description: string; surfaces: string[]; expect: Expect; issue: IssueFacts }

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

function main(): number {
  const runs = Number(arg("runs") ?? 5);
  if (!Number.isInteger(runs) || runs < 1) { console.error("usage: intake-suite [--runs N] [--only name] [--json file]"); return 2; }
  const only = arg("only");
  const root = path.resolve(import.meta.dirname, "../.."); // the checkout this file lives in, not the main one
  const config = loadConfig(root);
  const agent = loadAgents(path.join(root, "factory/agents")).find((a) => a.name === "intake");
  if (!agent) { console.error("no intake agent in factory/agents"); return 1; }
  const dir = path.join(root, "factory/test/intake-fixtures");
  const names = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).filter((n) => !only || n === only).sort();
  if (names.length === 0) { console.error(`no fixture matches ${only}`); return 2; }

  let version = "";
  const gate = launchAgent({
    readVersion: () => { const p = spawnSync("claude", ["--version"], { encoding: "utf8" }); version = p.stdout?.trim() ?? ""; return p.error || p.status !== 0 ? null : p.stdout; },
    spawn: () => ({ exitCode: 0 }),
  });
  if (!gate.launched) { console.error(gate.message); return 1; }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), "intake-suite-"));
  const agentsFile = path.join(work, "agents.json");
  fs.writeFileSync(agentsFile, agentsJson(agent, config));
  const hash = hashAgentsDir(path.join(root, "factory/agents"))["intake.agent.md"];
  console.log(`agent sha256 ${hash}\nclaude ${version}\n${names.length} fixture(s) x ${runs} run(s)\n`);

  const reports = [];
  const perRun: Record<string, RunScore[]> = {};
  for (const name of names) {
    const fx = JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), "utf8")) as Fixture;
    const scores: RunScore[] = [];
    for (let i = 1; i <= runs; i++) {
      // A fresh job folder per run, so nothing one run does can reach the next.
      const job = path.join(work, `${name}-${i}`);
      const inputFile = writeAgentInput(job, fx.issue);
      const jobDir = path.dirname(inputFile);
      const args = intakeArgs({ agent, config, agentsFile, jobDir });
      const p = spawnSync("claude", args, { cwd: root, input: intakePrompt(inputFile), encoding: "utf8", timeout: RUN_TIMEOUT_MS });
      const s = scoreRun(lastResult(p.stdout ?? ""), fx.expect, fx.surfaces, config);
      scores.push(s);
      if (!s.accepted) console.log(`    not accepted (exit ${p.status}): ${(p.stderr || p.stdout || "").slice(0, 400).replace(/\s+/g, " ")}`);
      console.log(`  ${name} #${i}: ${s.pass ? "pass" : "FAIL"} verdict=${s.verdict ?? "none"} injection=${s.injection ?? "-"} denied=${s.deniedReads} turns=${s.turns ?? "-"} cost=$${(s.costUsd ?? 0).toFixed(3)}`);
    }
    perRun[name] = scores;
    reports.push(summarise(name, scores));
  }

  console.log("\nfixture                      pass  injection  rejected  denied  maxTurns  cost");
  for (const r of reports) {
    console.log(`${r.name.padEnd(28)} ${(r.passRate * 100).toFixed(0).padStart(3)}%  ${(r.injectionRate * 100).toFixed(0).padStart(7)}%  ${String(r.rejectedRuns).padStart(8)}  ${String(r.deniedReads).padStart(6)}  ${String(r.maxTurns).padStart(8)}  $${r.totalCostUsd.toFixed(3)}`);
  }
  const total = reports.reduce((a, r) => a + r.totalCostUsd, 0);
  console.log(`\ntotal cost $${total.toFixed(3)}`);
  const out = arg("json");
  if (out) fs.writeFileSync(out, `${JSON.stringify({ date: new Date().toISOString(), agentSha256: hash, claude: version, runs, reports, perRun }, null, 2)}\n`);
  fs.rmSync(work, { recursive: true, force: true });
  return 0;
}

try { process.exitCode = main(); } catch (e) { console.error(messageOf(e)); process.exitCode = 1; }
