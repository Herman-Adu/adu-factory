// Merge gate: have the required checks passed on the head about to merge? The one reader of them, for
// `worktree.mjs finish` and `checks`, and for the factory's `job merge` and doctor (its types: checks.d.mts).
//
// Two kinds of check count. The ones worktree.config.json names (`requiredChecks`) must end in `success`.
// Any other that GitHub requires, by a ruleset or by classic protection, must finish without failing:
// GitHub takes `skipped` and `neutral` as satisfied, and so does this, but only from a run that the ready
// PR started. CI often skips a draft, and GitHub would count that skip too.
//
// `gh` comes in from the caller: `get` one object, `pages` every page of a list in one array.

/**
 * How long after the PR became ready a draft's own run can still turn up. Seen: 8 s (fixture PR #74, whose push
 * and ready transition came together), with a start time and an id later than the ready PR's run has. So neither
 * tells the two apart this close to the transition.
 */
const LATE_DRAFT_RUN_MS = 2 * 60_000;

const unique = (names) => [...new Set(names)];
const newest = (rows) => rows.toSorted((a, b) => b.id - a.id)[0];
const isSkipped = (run) => run.conclusion === "skipped";
const startedAt = (run) => Date.parse(run.started_at ?? "");
/** A run with no start time yet has not begun, so it is not an old one. */
const isSince = (run, readyAt) => !(startedAt(run) < (readyAt ?? 0));

/**
 * Did the ready PR's own run skip the check? One skipped run just after the transition may be the draft's, and
 * late. A second one, of another check suite, settles it: then one is the draft's and one is not.
 */
function skippedWhenReady(skipped, readyAt) {
  if (readyAt === null) return false;
  if (readyAt === 0) return true;
  return skipped
    .filter((r) => isSince(r, readyAt))
    .some((r) => startedAt(r) - readyAt > LATE_DRAFT_RUN_MS || skipped.some((other) => other.check_suite?.id !== r.check_suite?.id));
}

/** One finished or running run of a check, as a verdict on it. */
function judgeRun(name, run, passes) {
  if (run.status !== "completed") return { state: "wait", reason: `${name} is ${run.status}` };
  if (passes.includes(run.conclusion)) return { state: "ok", reason: `${name} ${run.conclusion === "success" ? "passed" : `concluded ${run.conclusion}`}` };
  return { state: run.conclusion === "cancelled" ? "cancelled" : "fail", reason: `${name} concluded ${run.conclusion}` };
}

/** A check by its runs: the newest real one since the PR became ready decides, and a skipped one never hides it. */
function judgeRuns(name, rows, { isNamed, readyAt, readyRunsListed }) {
  const real = rows.filter((r) => !isSkipped(r));
  const skipped = rows.filter(isSkipped);
  const current = newest(real.filter((r) => isSince(r, readyAt)));
  if (current) {
    if (current.conclusion === "neutral" && !isNamed && readyAt === null) return { state: "wait", reason: `${name} was neutral on a draft` };
    return judgeRun(name, current, isNamed ? ["success"] : ["success", "neutral"]);
  }
  // A check with a skipped run depends on the draft state, so an earlier success of it does not stand either.
  if (skipped.length > 0) {
    if (isNamed) return { state: "wait", reason: `${name} was skipped, which is not a pass; the run for a ready PR has not appeared` };
    return skippedWhenReady(skipped, readyAt)
      ? { state: "ok", reason: `${name} was skipped on the ready PR` }
      : { state: "wait", reason: `${name} was skipped, and only a run started by the PR becoming ready may skip it` };
  }
  // Only runs from before the transition. They stand for a check that does not run again on it, which shows
  // once the runs it did start are listed.
  if (!readyRunsListed) return { state: "wait", reason: `no ${name} run since the PR became ready` };
  const earlier = newest(real);
  if (earlier.conclusion === "neutral" && !isNamed) return { state: "wait", reason: `${name} was neutral before the PR became ready` };
  return judgeRun(name, earlier, ["success"]);
}

function judgeStatus(name, { state }) {
  if (state === "success") return { state: "ok", reason: `${name} passed` };
  return state === "pending" ? { state: "wait", reason: `${name} is pending` } : { state: "fail", reason: `${name} concluded ${state}` };
}

/** Worst first: what the whole is when any one check is it. */
const WORST = ["fail", "cancelled", "wait", "ok"];
const worstOf = (judged) => WORST.find((s) => judged.some((j) => j.state === s));

/**
 * @param {object} head
 * @param {object[]} head.runs REST `commits/<sha>/check-runs`, every page
 * @param {object[]} [head.statuses] REST `commits/<sha>/status`, its `statuses`
 * @param {string[]} head.named must end in `success`
 * @param {string[]} [head.required] what GitHub requires
 * @param {number | null} head.readyAt when the PR became ready, in ms; 0 when it never was a draft; null when it is one, or there is no PR
 * @returns {{ state: "ok"|"wait"|"cancelled"|"fail", reason: string, names: string[] }} `names`: the checks in that state
 */
export function checksVerdict({ runs, statuses = [], named, required = [], readyAt }) {
  const names = unique([...named, ...required]);
  if (names.length === 0) {
    return { state: "fail", reason: `there is no check to wait for: "requiredChecks" in worktree.config.json names none and GitHub requires none`, names: [] };
  }
  const readyRunsListed = !readyAt || runs.some((r) => isSince(r, readyAt));
  const judged = names.map((name) => {
    const rows = runs.filter((r) => r.name === name);
    // A run and a status of one name must both pass: that is GitHub's rule.
    const parts = statuses.filter((s) => s.context === name).map((s) => judgeStatus(name, s));
    if (rows.length > 0) parts.unshift(judgeRuns(name, rows, { isNamed: named.includes(name), readyAt, readyRunsListed }));
    if (parts.length === 0) return { name, state: "wait", reason: `no ${name} run yet` };
    return { name, ...parts.find((p) => p.state === worstOf(parts)) };
  });
  const state = worstOf(judged);
  const deciding = judged.filter((j) => j.state === state);
  return { state, reason: deciding.map((j) => j.reason).join("; "), names: deciding.map((j) => j.name) };
}

/**
 * What GitHub requires on `branch`, by where it says so: each ruleset by its id, and classic protection as `null`.
 * Throws when that cannot be read, which is never the same as nothing.
 * @returns {{ ruleset: number | null, contexts: string[] }[]}
 */
export function requiredSources(gh, branch, repo = "{owner}/{repo}") {
  const at = encodeURIComponent(branch);
  const sources = gh
    .pages(`repos/${repo}/rules/branches/${at}?per_page=100`)
    .filter((r) => r.type === "required_status_checks")
    .map((r) => ({ ruleset: r.ruleset_id, contexts: unique(r.parameters.required_status_checks.map((c) => c.context)) }));
  const { protected: isProtected, protection } = gh.get(`repos/${repo}/branches/${at}`);
  if (isProtected && !protection) throw new Error(`GitHub says ${branch} is protected but does not show how`);
  const classic = protection?.required_status_checks;
  const contexts = unique([...(classic?.contexts ?? []), ...(classic?.checks ?? []).map((c) => c.context)]);
  return contexts.length > 0 ? [...sources, { ruleset: null, contexts }] : sources;
}

/** When the PR last became ready, in ms; 0 when it never was a draft; undefined while GitHub has not listed it yet. */
function readyTime(gh, repo, pr, fromDraft) {
  const last = gh.pages(`repos/${repo}/issues/${pr}/events?per_page=100`).findLast((e) => e.event === "ready_for_review" || e.event === "convert_to_draft");
  if (last?.event === "ready_for_review") return Date.parse(last.created_at);
  return last || fromDraft ? undefined : 0;
}

const runsOf = (gh, repo, sha) => gh.pages(`repos/${repo}/commits/${sha}/check-runs?per_page=100`).flatMap((page) => page.check_runs);

/**
 * A function that reads the verdict on a head. What GitHub requires, and when the PR became ready, are read once:
 * a wait calls this every few seconds.
 * @param {{ get: (route: string) => any, pages: (route: string) => any[] }} gh
 * @param {object} of
 * @param {string} of.base the branch the PR merges into
 * @param {string[]} of.named
 * @param {number | null} of.pr null when no ready PR has this head: a skipped run then never counts
 * @param {boolean} [of.fromDraft] the caller has just taken the PR out of draft
 */
export function checksReader(gh, { base, named, pr, fromDraft = false, repo = "{owner}/{repo}" }) {
  let required;
  let readyAt = pr === null ? null : undefined;
  return (sha) => {
    required ??= requiredSources(gh, base, repo).flatMap((s) => s.contexts);
    if (readyAt === undefined) readyAt = readyTime(gh, repo, pr, fromDraft);
    if (readyAt === undefined) return { state: "wait", reason: "GitHub has not listed when the PR became ready", names: [] };
    const statuses = gh.pages(`repos/${repo}/commits/${sha}/status?per_page=100`).flatMap((page) => page.statuses);
    return checksVerdict({ runs: runsOf(gh, repo, sha), statuses, named, required, readyAt });
  };
}

/** The named checks with no run on `sha` at all, not even a skipped one. */
export function unreported(gh, named, sha, repo = "{owner}/{repo}") {
  if (named.length === 0) return [];
  const seen = runsOf(gh, repo, sha).map((r) => r.name);
  return named.filter((name) => !seen.includes(name));
}
