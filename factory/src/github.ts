// All GitHub access is `gh api` (REST). `gh issue` / `gh pr` use GraphQL, which
// is blocked in Claude Code cloud sessions.
import { execFileSync } from "node:child_process";

import type { Blocker, MergedPr } from "./frontier.ts";
import type { IssueFacts } from "./intake.ts";

function api(args: string[], cwd?: string): unknown {
  const out = execFileSync("gh", ["api", ...args], {
    encoding: "utf8", cwd, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024,
  });
  return out.trim() === "" ? null : JSON.parse(out);
}

/** Every page of a collection, flattened. */
function paged(path: string, cwd?: string): unknown[] {
  const pages = api(["--paginate", "--slurp", path], cwd);
  return (Array.isArray(pages) ? pages : []).flat();
}

type Raw = Record<string, unknown>;

export function getIssue(repo: string, n: number, cwd?: string): IssueFacts {
  const i = api([`repos/${repo}/issues/${n}`], cwd) as Raw;
  return {
    number: n,
    state: String(i["state"]),
    isPullRequest: i["pull_request"] != null,
    labels: ((i["labels"] as Raw[]) ?? []).map((l) => String(l["name"])),
    body: String(i["body"] ?? ""),
  };
}

/** Reads the dependencies list, never issue_dependencies_summary: the summary lags. */
export function getBlockers(repo: string, n: number, cwd?: string): Blocker[] {
  return (paged(`repos/${repo}/issues/${n}/dependencies/blocked_by?per_page=100`, cwd) as Raw[]).map((b) => ({
    number: Number(b["number"]),
    state: b["state"] === "open" ? "open" : "closed",
  }));
}

/** Merged PRs into `base` only: a blocker merged into another branch has not reached it. */
export function getMergedPrs(repo: string, base: string, cwd?: string): MergedPr[] {
  return (paged(`repos/${repo}/pulls?state=closed&base=${encodeURIComponent(base)}&per_page=100`, cwd) as Raw[])
    .filter((p) => p["merged_at"] != null && (p["base"] as Raw)["ref"] === base)
    .map((p) => ({ number: Number(p["number"]), headRef: String((p["head"] as Raw)["ref"]) }));
}

export function isPrMerged(repo: string, pr: number, cwd?: string): boolean {
  return (api([`repos/${repo}/pulls/${pr}`], cwd) as Raw)["merged"] === true;
}

export function closeIssue(repo: string, n: number, cwd?: string): void {
  api(["-X", "PATCH", `repos/${repo}/issues/${n}`, "-f", "state=closed", "-f", "state_reason=completed"], cwd);
}

export function repoOf(cwd?: string): string {
  const r = api(["repos/{owner}/{repo}"], cwd) as Raw;
  return String(r["full_name"]);
}
