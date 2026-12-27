// The deterministic brake. Checks come from the MAIN checkout's checks.json, so
// a branch cannot edit the checks it is judged by; any change to a protected
// path fails the gate outright.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { guardRecords } from "./guard.ts";
import { acquireLock, releaseLock } from "./lock.ts";
import type { Checks, GateResult } from "./schemas.ts";

/** `dir/**` matches anything under dir; `*` stays within one path segment. */
export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i] as string;
    if (c === "*" && glob[i + 1] === "*") {
      out += ".*";
      i += 1;
      if (glob[i + 1] === "/") i += 1;
    } else if (c === "*") out += "[^/]*";
    else out += c.replace(/[.+^${}()|[\]\\?]/g, "\\$&");
  }
  // `s`: with -z, git returns names intact, and a name may contain a newline,
  // which `.` would not match.
  return new RegExp(`^${out}$`, "s");
}

export function protectedViolations(files: string[], patterns: string[]): string[] {
  const res = patterns.map(globToRegExp);
  return files.filter((f) => res.some((r) => r.test(f)));
}

/**
 * Every path the branch touches. `--no-renames` so a move reports both its
 * source and its destination (rename detection lists only the destination, which
 * hides a protected file being moved out); `-z` so git never quotes a name, which
 * would hide a protected prefix behind a leading quote.
 */
export const changedFiles = (worktree: string, base: string): string[] => changedSince(worktree, `origin/${base}`);

/** The same, against where the branch left any ref. */
export function changedSince(worktree: string, ref: string): string[] {
  const out = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", `${ref}...HEAD`], {
    cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  return out.split("\0").filter(Boolean);
}

const tailOf = (text: string) => text.trimEnd().split(/\r?\n/).slice(-30).join("\n").slice(-2000);

export interface RunOptions {
  checks: Checks;
  worktree: string;
  /** The job's folder: the checks run the branch's own code, which must not write the records later agents trust. */
  jobDir: string;
  protectedPaths: string[];
  base: string;
  round: number;
  phase: GateResult["phase"];
  now?: () => Date;
}

/** The lock of a job's gate: `bin/gate` holds it for one run, `job merge` for the whole merge. */
export const gateLockFile = (jobDir: string): string => path.join(jobDir, "gate.lock");

/**
 * One gate per job at a time, held until its report is written: that report is a forged record to another gate
 * whose checks are still running. Throws when another gate holds it.
 */
export function withGateLock<T>(jobDir: string, run: () => T): T {
  const file = gateLockFile(jobDir);
  const held = acquireLock(file, new Date());
  if (held !== null) throw new Error(held);
  try {
    return run();
  } finally {
    releaseLock(file);
  }
}

export function runGate(opts: RunOptions): GateResult {
  const now = opts.now ?? (() => new Date());
  const violations = protectedViolations(changedFiles(opts.worktree, opts.base), opts.protectedPaths);

  const restoreRecords = guardRecords(opts.jobDir);
  const results: GateResult["results"] = opts.checks.checks.map((c) => {
    const started = Date.now();
    const r = spawnSync(c.command, {
      cwd: opts.worktree, shell: true, encoding: "utf8", timeout: c.timeoutSeconds * 1000,
      maxBuffer: 32 * 1024 * 1024, windowsHide: true,
    });
    const timedOut = r.error !== undefined && "code" in r.error && r.error.code === "ETIMEDOUT";
    return {
      name: c.name,
      exitCode: r.status,
      durationMs: Date.now() - started,
      timedOut,
      tail: tailOf(`${r.stdout ?? ""}${r.stderr ?? ""}`),
    };
  });

  const touched = restoreRecords();
  if (touched.length > 0) {
    results.push({
      name: "job records", exitCode: 1, durationMs: 0, timedOut: false,
      tail: `a check changed records in the job folder that are not the branch's own (${touched.join(", ")}); they were put back, and any version it wrote is kept as tampered-<n>-<name>`,
    });
  }

  return {
    round: opts.round,
    phase: opts.phase,
    passed: violations.length === 0 && results.every((r) => r.exitCode === 0 && !r.timedOut),
    at: now().toISOString(),
    protectedViolations: violations,
    results,
  };
}

/** Where a round's gate report lives, relative to the job folder. Each phase has its own, so a failed merge does not overwrite the report the reviews followed. */
export const gateFile = (round: number, phase: GateResult["phase"]): string => `round-${round}-gate${phase === "pre-merge" ? "-pre-merge" : ""}.md`;

/** The failing checks as text a builder can read on the next round. `job.gate` is cleared when the job returns to build. */
export function gateReport(g: GateResult): string {
  const lines = [`# Gate ${g.passed ? "passed" : "failed"}: round ${g.round}, ${g.phase}`, ""];
  for (const v of g.protectedViolations) lines.push(`- protected path touched: ${v}`);
  for (const r of g.results) {
    lines.push(`- ${r.name}: ${r.timedOut ? "timed out" : r.exitCode === 0 ? "passed" : `failed (exit ${r.exitCode})`}`);
  }
  for (const r of g.results.filter((x) => x.exitCode !== 0 || x.timedOut)) lines.push("", `## ${r.name}`, "", "```", r.tail, "```");
  return `${lines.join("\n")}\n`;
}

/** Saves a gate's report for the next build round. A pre-review run voids an earlier pre-merge report of its round: that judged a head since re-gated. */
export function writeGateReport(jobDir: string, g: GateResult): void {
  if (g.phase === "pre-review") fs.rmSync(path.join(jobDir, gateFile(g.round, "pre-merge")), { force: true });
  fs.writeFileSync(path.join(jobDir, gateFile(g.round, g.phase)), gateReport(g));
}
