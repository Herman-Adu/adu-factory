// Probe: what do `--max-turns` and `--max-budget-usd` return when the cap is hit?
// Run: node docs/probes/caps.mjs   (spends a few cents; needs `claude` logged in)
// Prints one JSON line per probe: the fields the spine cares about. Findings: docs/probes/caps.md.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "caps-probe-"));
const task = "Run `echo one` with the Bash tool. Only after you have seen its output, run `echo two` with the Bash tool. Then run `echo three` the same way, one call per turn, never in parallel. Then say done.";
const version = spawnSync("claude", ["--version"], { encoding: "utf8" }).stdout.trim();
const probes = { "max-turns": ["--max-turns", "1"], "max-budget-usd": ["--max-budget-usd", "0.001"] };

for (const [name, flags] of Object.entries(probes)) {
  const p = spawnSync("claude", ["-p", ...flags, "--output-format", "json", "--no-session-persistence"], { cwd: dir, input: task, encoding: "utf8" });
  let out;
  try { out = JSON.parse(p.stdout); } catch { out = null; }
  // Observed: some setups print an array of events with the result last, others the bare result.
  const result = Array.isArray(out) ? out.findLast((e) => e?.type === "result") : out;
  console.log(JSON.stringify({
    version, probe: name, exit: p.status, stdoutIsArray: Array.isArray(out),
    subtype: result?.subtype, is_error: result?.is_error, terminal_reason: result?.terminal_reason,
    num_turns: result?.num_turns, total_cost_usd: result?.total_cost_usd,
    structured_output_present: result !== undefined && result !== null && "structured_output" in result,
    errors: result?.errors,
  }));
}
fs.rmSync(dir, { recursive: true, force: true });
