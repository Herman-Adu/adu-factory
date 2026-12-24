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
 * How long after its event, or after the first run of the same event, a run can still turn up. Seen: 8 s (fixture
 * PR #74, whose push and ready transition came together). There the draft's run had a later start and a higher id
 * than the ready PR's.
 */
const LATE_RUN_MS = 2 * 60_000;
/** How long the runs that ready starts usually take to be listed; 5 s is the most seen. */
const LISTED_MS = 30_000;

const PR_EVENTS = ["pull_request", "pull_request_target"];

const unique = (names) => [...new Set(names)];
const newest = (rows) => rows.toSorted((a, b) => b.id - a.id)[0];
const isSkipped = (run) => run.conclusion === "skipped";
const startedAt = (run) => Date.parse(run.started_at ?? "");
/** A run with no start time yet has not begun, so it is not an old one. */
const isSince = (run, readyAt) => !(startedAt(run) < (readyAt ?? 0));
const workflowRunOf = (run, workflowRuns) => workflowRuns.find((w) => w.check_suite_id === run.check_suite?.id);

/**
 * Did the PR becoming ready (or a push after it) start this run? A check run's own start can be later than the
 * transition for a draft's run, so its workflow run is asked: that one is created when the event comes in, and a
 * re-run keeps the time. Just after the transition the event can still be the draft's push. Then one of two things
 * tells: the head's first runs are too old for this one to belong to them, or the same workflow has reported this
 * check twice, once for the draft and once for the ready PR. That a second workflow run exists is not enough: a job
 * that `needs` another is not listed until that one ends.
 * @param {object[]} rows every run of the check
 */
function startedByReady(run, rows, { readyAt, workflowRuns }) {
  if (readyAt === null) return false;
  if (readyAt === 0) return true;
  const own = workflowRunOf(run, workflowRuns);
  if (own && !PR_EVENTS.includes(own.event)) return false;
  const came = own ? Date.parse(own.created_at) : startedAt(run);
  if (!(came > readyAt)) return false;
  const forPr = workflowRuns.filter((w) => PR_EVENTS.includes(w.event));
  const first = Math.min(readyAt, ...forPr.map((w) => Date.parse(w.created_at)));
  if (came - first > LATE_RUN_MS) return true;
  return rows.some((r) => forPr.some((w) => w !== own && w.workflow_id === own?.workflow_id && w.check_suite_id === r.check_suite?.id));
}

/** Is the check's own workflow running for the PR without having reported it yet? Then what it said before is about to be replaced. */
function isRunningAgain(rows, { workflowRuns }) {
  const workflows = rows.map((r) => workflowRunOf(r, workflowRuns)?.workflow_id);
  return workflowRuns.some(
    (w) => w.status !== "completed" && PR_EVENTS.includes(w.event) && workflows.includes(w.workflow_id) && !rows.some((r) => r.check_suite?.id === w.check_suite_id),
  );
}

/** One run of a check, as a verdict on it. */
function judgeRun(name, run) {
  if (run.status !== "completed") return { state: "wait", reason: `${name} is ${run.status}` };
  if (run.conclusion === "success") return { state: "ok", reason: `${name} passed` };
  return { state: run.conclusion === "cancelled" ? "cancelled" : "fail", reason: `${name} concluded ${run.conclusion}` };
}

/** `skipped` or `neutral` on a check that only GitHub requires: `ended` are its runs that ended so, `rows` all of them. */
function judgeSatisfied(name, ended, rows, head) {
  const how = ended[0].conclusion;
  return ended.some((r) => startedByReady(r, rows, head))
    ? { state: "ok", reason: `${name} was ${how} on the ready PR` }
    : { state: "wait", reason: `${name} was ${how}, which counts only from a run the ready PR started (does its workflow run on ready_for_review?)` };
}

/** The newest run that did not skip since the PR became ready: it decides, and a skipped one never hides it. */
const currentOf = (rows, readyAt) => newest(rows.filter((r) => !isSkipped(r) && isSince(r, readyAt)));

/** A check by its runs. */
function judgeRuns(name, rows, isNamed, head) {
  const { readyAt, draftedAt, now, readyRunsListed } = head;
  const current = currentOf(rows, readyAt);
  const isSatisfied = current?.conclusion === "neutral" && !isNamed;
  if (current && !isSatisfied) return judgeRun(name, current);
  if (isRunningAgain(rows, head)) return { state: "wait", reason: `no ${name} run yet from the workflow that is running for the ready PR` };
  if (isSatisfied) return judgeSatisfied(name, [current], rows, head);

  const skipped = rows.filter(isSkipped);
  const earlier = newest(rows.filter((r) => !isSkipped(r)));
  if (skipped.length > 0) {
    // It depends on the draft state, so an earlier success does not stand for a named one.
    if (isNamed) return { state: "wait", reason: `${name} was skipped, which is not a pass, and has no other run for the ready PR (does its workflow run on ready_for_review?)` };
    if (earlier && earlier.conclusion !== "success") return { state: "wait", reason: `${name} was skipped after a run that concluded ${earlier.conclusion}` };
    return judgeSatisfied(name, skipped, rows, head);
  }
  // Only runs from before the transition, and no sign of a new one. A success stands for a check that does not run
  // again on it, once the runs that ready did start are listed. Anything else may be about to be replaced, and so may
  // a success from before the PR went back to draft: those count when even a late run would be listed.
  const stands = earlier.conclusion === "success" && startedAt(earlier) > draftedAt && readyRunsListed;
  if (now - readyAt <= (stands ? LISTED_MS : LATE_RUN_MS)) return { state: "wait", reason: `no ${name} run since the PR became ready` };
  return earlier.conclusion === "neutral" && !isNamed ? judgeSatisfied(name, [earlier], rows, head) : judgeRun(name, earlier);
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
 * @param {number} [head.draftedAt] when the PR last went back to draft, in ms
 * @param {object[]} [head.workflowRuns] REST `actions/runs?head_sha=<sha>`: needed for a check whose last word may not be from the ready PR (`needsOrigin`)
 * @param {number} head.now
 * @returns {{ state: "ok"|"wait"|"cancelled"|"fail", reason: string, names: string[] }} `names`: the checks in that state
 */
export function checksVerdict({ runs, statuses = [], named, required = [], readyAt, draftedAt = 0, workflowRuns = [], now }) {
  const names = unique([...named, ...required]);
  if (names.length === 0) {
    return { state: "fail", reason: `there is no check to wait for: "requiredChecks" in worktree.config.json names none and GitHub requires none`, names: [] };
  }
  const head = { readyAt, draftedAt, workflowRuns, now, readyRunsListed: !readyAt || runs.some((r) => isSince(r, readyAt)) };
  const judged = names.map((name) => {
    const rows = runs.filter((r) => r.name === name);
    // A run and a status of one name must both pass: that is GitHub's rule.
    const parts = statuses.filter((s) => s.context === name).map((s) => judgeStatus(name, s));
    if (rows.length > 0) parts.unshift(judgeRuns(name, rows, named.includes(name), head));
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

/** When the PR last became ready and last went back to draft, in ms (0: never); null while GitHub has not listed that it is ready. */
function transitions(gh, repo, pr, fromDraft) {
  const events = gh.pages(`repos/${repo}/issues/${pr}/events?per_page=100`);
  const last = (name) => Date.parse(events.findLast((e) => e.event === name)?.created_at ?? "") || 0;
  const [readyAt, draftedAt] = [last("ready_for_review"), last("convert_to_draft")];
  return draftedAt > readyAt || (fromDraft && readyAt === 0) ? null : { readyAt, draftedAt };
}

const runsOf = (gh, repo, sha) => gh.pages(`repos/${repo}/commits/${sha}/check-runs?per_page=100`).flatMap((page) => page.check_runs);
const statusesOf = (gh, repo, sha) => gh.pages(`repos/${repo}/commits/${sha}/status?per_page=100`).flatMap((page) => page.statuses);
const requiredContexts = (gh, base, repo) => requiredSources(gh, base, repo).flatMap((s) => s.contexts);

/** Has any of these checks reported, but with nothing since the PR became ready that settles it alone? */
const needsOrigin = (runs, names, readyAt) =>
  names.some((name) => {
    const rows = runs.filter((r) => r.name === name);
    const current = currentOf(rows, readyAt);
    return rows.length > 0 && (!current || current.conclusion === "neutral");
  });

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
export function checksReader(gh, { base, named, pr, fromDraft = false, repo = "{owner}/{repo}", now = Date.now }) {
  let required;
  let when = pr === null ? { readyAt: null } : null;
  return (sha) => {
    required ??= requiredContexts(gh, base, repo);
    when ??= transitions(gh, repo, pr, fromDraft);
    if (when === null) return { state: "wait", reason: "GitHub has not listed when the PR became ready", names: [] };
    const runs = runsOf(gh, repo, sha);
    const workflowRuns = when.readyAt > 0 && needsOrigin(runs, [...named, ...required], when.readyAt) ? gh.pages(`repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`).flatMap((page) => page.workflow_runs) : [];
    return checksVerdict({ runs, statuses: statusesOf(gh, repo, sha), named, required, ...when, workflowRuns, now: now() });
  };
}

/** The checks that say nothing at all about `sha` yet, not even a skipped run: the named ones, or what GitHub requires when none is. */
export function unreported(gh, { base, named, repo = "{owner}/{repo}" }, sha) {
  const seen = [...runsOf(gh, repo, sha).map((r) => r.name), ...statusesOf(gh, repo, sha).map((s) => s.context)];
  return (named.length > 0 ? named : requiredContexts(gh, base, repo)).filter((name) => !seen.includes(name));
}
