// All GitHub access is `gh api` (REST). `gh issue` / `gh pr` use GraphQL, which
// is blocked in Claude Code cloud sessions.
import { execFileSync } from "node:child_process";

import type { Blocker, MergedPr } from "./frontier.ts";
import type { IssueComment, IssueFacts } from "./intake.ts";
import type { CheckState } from "./merge-checks.ts";
import type { QueueIssue } from "./queue.ts";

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

/** The pure half of `getIssue`: the raw API objects in, the facts out. Tested without GitHub. */
export function toIssueFacts(n: number, i: Raw, comments: Raw[]): IssueFacts {
  const parent = i["parent_issue_url"];
  return {
    number: n,
    state: String(i["state"]),
    isPullRequest: i["pull_request"] != null,
    labels: ((i["labels"] as Raw[]) ?? []).map((l) => String(l["name"])),
    body: String(i["body"] ?? ""),
    parentIssueUrl: typeof parent === "string" && parent !== "" ? parent : null,
    comments: comments.map(toComment),
  };
}

function toComment(c: Raw): IssueComment {
  // A deleted account has no user object; say so rather than invent an author.
  const user = c["user"] as Raw | null | undefined;
  return {
    author: user ? String(user["login"]) : "ghost",
    association: String(c["author_association"] ?? "NONE"),
    userType: user ? String(user["type"]) : "unknown",
    body: String(c["body"] ?? ""),
    createdAt: String(c["created_at"] ?? ""),
  };
}

/** The open issues carrying a label, pull requests left out (the issues API lists both). */
export function toQueueIssues(raw: Raw[]): QueueIssue[] {
  return raw
    .filter((i) => i["pull_request"] == null)
    .map((i) => ({ number: Number(i["number"]), title: String(i["title"] ?? ""), labels: ((i["labels"] as Raw[]) ?? []).map((l) => String(l["name"])) }));
}

export function listQueued(repo: string, label: string, cwd?: string): QueueIssue[] {
  return toQueueIssues(paged(`repos/${repo}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100`, cwd) as Raw[]);
}

export function getIssue(repo: string, n: number, cwd?: string): IssueFacts {
  const i = api([`repos/${repo}/issues/${n}`], cwd) as Raw;
  return toIssueFacts(n, i, paged(`repos/${repo}/issues/${n}/comments?per_page=100`, cwd) as Raw[]);
}

/** The parent issue's body for the agent's context, or null when it cannot be read. Only a GitHub API URL is fetched. */
export function getParentBody(url: string, cwd?: string): string | null {
  const m = /^https:\/\/api\.github\.com\/(repos\/[^/]+\/[^/]+\/issues\/\d+)$/.exec(url);
  if (!m) return null;
  try {
    const body = (api([m[1] as string], cwd) as Raw).body;
    return typeof body === "string" ? body : null;
  } catch {
    return null;
  }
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

/** The open PR whose head is `owner:branch`, or null. The body is what its `Closes #n` line is read from. */
export function findOpenPr(repo: string, branch: string, cwd?: string): { number: number; draft: boolean; body: string } | null {
  const owner = repo.split("/")[0] as string;
  const prs = api([`repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`], cwd) as Raw[] | null;
  const pr = prs?.[0];
  return pr ? { number: Number(pr["number"]), draft: pr["draft"] === true, body: String(pr["body"] ?? "") } : null;
}

/** When the host merged the PR (its `merged_at`, ISO 8601), or null while it is not merged. The host is the one witness of the time. */
export function prMergedAt(repo: string, pr: number, cwd?: string): string | null {
  const p = api([`repos/${repo}/pulls/${pr}`], cwd) as Raw;
  return p["merged"] === true && typeof p["merged_at"] === "string" ? new Date(p["merged_at"]).toISOString() : null;
}

export const isPrMerged = (repo: string, pr: number, cwd?: string): boolean => prMergedAt(repo, pr, cwd) !== null;

export function closeIssue(repo: string, n: number, cwd?: string): void {
  api(["-X", "PATCH", `repos/${repo}/issues/${n}`, "-f", "state=closed", "-f", "state_reason=completed"], cwd);
}

/** Closes a pull request without merging it. */
export function closePr(repo: string, pr: number, cwd?: string): void {
  api(["-X", "PATCH", `repos/${repo}/pulls/${pr}`, "-f", "state=closed"], cwd);
}

/** `gh api` reports a failed call as "gh: <message> (HTTP <status>)" on stderr. A missing issue says "Not Found", a missing label this. */
export const isLabelAbsent = (stderr: string): boolean => /Label does not exist \(HTTP 404\)/.test(stderr);

/** Takes a label off an issue. A label the issue does not carry (HTTP 404) is already the wanted state. */
export function removeLabel(repo: string, n: number, label: string, cwd?: string): void {
  try {
    api(["-X", "DELETE", `repos/${repo}/issues/${n}/labels/${encodeURIComponent(label)}`], cwd);
  } catch (e) {
    if (!isLabelAbsent(String((e as { stderr?: unknown }).stderr ?? ""))) throw e;
  }
}

/** Create-only: there is no edit and no delete here, so a posted comment is never rewritten. */
export function postComment(repo: string, n: number, body: string, cwd?: string): void {
  api(["-X", "POST", `repos/${repo}/issues/${n}/comments`, "-f", `body=${body}`], cwd);
}

/** Opens an issue with its labels and returns its number. Create-only, like `postComment`. */
export function createIssue(repo: string, title: string, body: string, labels: string[], cwd?: string): number {
  const r = api(["-X", "POST", `repos/${repo}/issues`, "-f", `title=${title}`, "-f", `body=${body}`, ...labels.flatMap((l) => ["-f", `labels[]=${l}`])], cwd) as Raw;
  const n = Number(r["number"]);
  if (!Number.isInteger(n) || n <= 0) throw new Error("GitHub did not return the new issue's number");
  return n;
}

export function repoOf(cwd?: string): string {
  const r = api(["repos/{owner}/{repo}"], cwd) as Raw;
  return String(r["full_name"]);
}

/**
 * Takes a PR out of draft. REST has no endpoint for it (PATCH pulls/{n} ignores `draft`), so this is the one
 * GraphQL call, the same one `worktree.mjs finish` makes. Already ready is not an error.
 */
export function markPrReady(repo: string, pr: number, cwd?: string): void {
  const p = api([`repos/${repo}/pulls/${pr}`], cwd) as Raw;
  if (p["draft"] !== true) return;
  api(["graphql", "-f", `query=mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{isDraft}}}`, "-f", `id=${String(p["node_id"])}`], cwd);
}

/** The pure half of `requiredChecks`: the contexts of every `required_status_checks` rule, de-duplicated. */
export function toRequiredContexts(rules: Raw[]): string[] {
  const contexts = rules
    .filter((r) => r["type"] === "required_status_checks")
    .flatMap((r) => (((r["parameters"] as Raw | undefined)?.["required_status_checks"] as Raw[] | undefined) ?? []).map((c) => String(c["context"])));
  return [...new Set(contexts)];
}

/** The check contexts the rules for `branch` require (rulesets only; REST "Get rules for a branch"). */
export function requiredChecks(repo: string, branch: string, cwd?: string): string[] {
  return toRequiredContexts(paged(`repos/${repo}/rules/branches/${encodeURIComponent(branch)}?per_page=100`, cwd) as Raw[]);
}

/** A commit status's state as a check state: only `success` passes, `pending` waits, `failure` and `error` fail. */
function statusState(state: string): CheckState {
  if (state === "success") return "pass";
  return state === "pending" ? "pending" : "fail";
}

/**
 * The pure half of `checkStates`. Only a `success` or `neutral` conclusion passes: a `skipped` run is
 * how `verify` reports on a draft PR, so it must not count. The newest run of a name wins (a re-run
 * replaces the earlier one). A commit status counts under its context.
 */
export function toCheckStates(runs: Raw[], statuses: Raw[]): Record<string, CheckState> {
  const out: Record<string, CheckState> = {};
  for (const s of statuses) out[String(s["context"])] = statusState(String(s["state"]));
  // The newest run of a name wins, but a skipped run (how a draft PR reports) never hides a real one (#137).
  const beats = (a: Raw, b: Raw): boolean => {
    const aSkipped = a["conclusion"] === "skipped";
    const bSkipped = b["conclusion"] === "skipped";
    return aSkipped === bSkipped ? Number(a["id"]) > Number(b["id"]) : bSkipped;
  };
  const newest = new Map<string, Raw>();
  for (const r of runs) {
    const name = String(r["name"]);
    const seen = newest.get(name);
    if (seen === undefined || beats(r, seen)) newest.set(name, r);
  }
  for (const [name, r] of newest) {
    if (r["status"] !== "completed") out[name] = "pending";
    else if (r["conclusion"] === "success" || r["conclusion"] === "neutral") out[name] = "pass";
    else if (r["conclusion"] === "skipped") out[name] = "pending";
    else if (r["conclusion"] === "cancelled") out[name] = "cancelled";
    else out[name] = "fail";
  }
  return out;
}

/** The state of every check and commit status on `sha`, by context. */
export function checkStates(repo: string, sha: string, cwd?: string): Record<string, CheckState> {
  const runPages = api(["--paginate", "--slurp", `repos/${repo}/commits/${sha}/check-runs?per_page=100`], cwd);
  const runs = (Array.isArray(runPages) ? runPages : []).flatMap((p) => ((p as Raw)["check_runs"] as Raw[]) ?? []);
  const status = api([`repos/${repo}/commits/${sha}/status?per_page=100`], cwd) as Raw;
  return toCheckStates(runs, (status["statuses"] as Raw[]) ?? []);
}

/** The pure half of `rerunCancelled`: the workflow run ids behind the cancelled check runs named in `contexts`. */
export function cancelledRunIds(runs: Raw[], contexts: string[]): string[] {
  const ids = new Set<string>();
  for (const r of runs) {
    if (r["conclusion"] !== "cancelled" || !contexts.includes(String(r["name"]))) continue;
    const m = /\/actions\/runs\/(\d+)/.exec(String(r["details_url"] ?? ""));
    if (m?.[1] !== undefined) ids.add(m[1]);
  }
  return [...ids];
}

/**
 * Re-runs the workflow runs behind the cancelled check runs on `sha` (REST "Re-run a workflow": `POST
 * actions/runs/{id}/rerun`, the call that recovered #72 live). The run id is in the check run's `details_url`.
 */
export function rerunCancelled(repo: string, sha: string, contexts: string[], cwd?: string): void {
  const pages = api(["--paginate", "--slurp", `repos/${repo}/commits/${sha}/check-runs?per_page=100`], cwd);
  const runs = (Array.isArray(pages) ? pages : []).flatMap((p) => ((p as Raw)["check_runs"] as Raw[]) ?? []);
  const ids = cancelledRunIds(runs, contexts);
  if (ids.length === 0) throw new Error(`no workflow run found behind the cancelled ${contexts.join(", ")}`);
  for (const id of ids) api(["-X", "POST", `repos/${repo}/actions/runs/${id}/rerun`], cwd);
}

/** Merges through the REST API, only if the head is still `sha`: GitHub answers 409 when it moved. */
export function mergePr(repo: string, pr: number, method: "squash" | "merge" | "rebase", sha: string, cwd?: string): void {
  const r = api(["-X", "PUT", `repos/${repo}/pulls/${pr}/merge`, "-f", `merge_method=${method}`, "-f", `sha=${sha}`], cwd) as Raw | null;
  if (r?.["merged"] !== true) throw new Error(`GitHub did not merge PR #${pr}: ${String(r?.["message"] ?? "no answer")}`);
}
