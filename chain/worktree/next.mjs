// What to work on next, and claiming it. A sprint is an open issue labelled `sprint`; its
// sub-issues, in order, are the plan. Nothing is stored: every answer is read from GitHub. `gh`
// comes in from the caller (`get` one object, `pages` a whole list, `post` and `remove` writes).

import { failure } from "./lib.mjs";

export const SPRINT_LABEL = "sprint";
/** How many unplanned issues are named; the rest are counted. */
const UNPLANNED_NAMED = 10;

const repoRoute = (route) => `repos/{owner}/{repo}/${route}`;
const logins = (issue) => (issue.assignees ?? []).map((a) => a.login);

/** The open issues, pull requests left out, lowest number first. `filter` narrows the query. */
const openIssues = (pages, filter = "") =>
  pages(repoRoute(`issues?${filter}state=open&per_page=100`))
    .filter((i) => !i.pull_request)
    .sort((a, b) => a.number - b.number);

/** The first ready ticket of a sprint, or why none is. */
function reportSprint(pages, sprint, subs, stillOpen) {
  if (!subs.length) return [`next: sprint #${sprint.number} has no sub-issues`];
  const waiting = [];
  for (const t of subs.filter(stillOpen)) {
    const who = logins(t);
    if (who.length) {
      waiting.push(`      #${t.number} claimed by ${who.join(", ")}`);
      continue;
    }
    // The list, never issue_dependencies_summary: the summary lags a fresh edge.
    const blockers = pages(repoRoute(`issues/${t.number}/dependencies/blocked_by?per_page=100`)).filter(stillOpen);
    if (blockers.length) {
      waiting.push(`      #${t.number} blocked by ${blockers.map((b) => `#${b.number}`).join(", ")}`);
      continue;
    }
    return [
      // A title is its author's text: whitespace is flattened so it cannot add lines.
      `next: #${t.number} ${t.title.replace(/\s+/g, " ")}  (sprint #${sprint.number})`,
      `      ${t.html_url}`,
      `      ${t.comments} comment${t.comments === 1 ? "" : "s"}`,
      `      start-work #${t.number}`,
    ];
  }
  return [`next: no ticket in sprint #${sprint.number} is ready`, ...waiting];
}

/** One line counting the open issues that no open sprint plans, the newest named; nothing when there are none. */
function reportUnplanned(pages, inPlan, stillOpen) {
  // By URL, not number: a sub-issue can live in another repository.
  const urls = new Set(inPlan.map((i) => i.html_url));
  const unplanned = openIssues(pages)
    .filter((i) => stillOpen(i) && !urls.has(i.html_url))
    .reverse();
  if (!unplanned.length) return [];
  const names = unplanned.slice(0, UNPLANNED_NAMED).map((i) => `#${i.number}`).join(", ");
  const more = unplanned.length > UNPLANNED_NAMED ? ` and ${unplanned.length - UNPLANNED_NAMED} more` : "";
  return [`      in no open sprint: ${unplanned.length} open issue${unplanned.length === 1 ? "" : "s"} (${names}${more})`];
}

/**
 * Done sprints first (each to be closed), then the first ready ticket of the lowest-numbered sprint
 * that is not done, then what else is open.
 * @param {{ pages: (route: string) => any[] }} gh
 * @param {{ finished?: string }} [opts] the issue just merged: GitHub closes it a moment later, so it counts as closed
 * @returns {string[]} the lines to print
 */
export function reportNext({ pages }, { finished } = {}) {
  const stillOpen = (i) => i.state === "open" && String(i.number) !== String(finished);
  const subIssues = (sprint) => pages(repoRoute(`issues/${sprint.number}/sub_issues?per_page=100`));
  const sprints = openIssues(pages, `labels=${SPRINT_LABEL}&`);
  const lines = sprints.length ? [] : [`next: no open issue labelled \`${SPRINT_LABEL}\``];

  // What the unplanned count leaves out: the sprint issues themselves, and their sub-issues.
  const inPlan = [...sprints];
  const unread = [...sprints];
  while (unread.length) {
    const sprint = unread.shift();
    try {
      const subs = subIssues(sprint);
      inPlan.push(...subs);
      // An empty sprint is not done: it is still to be planned.
      if (!subs.length || subs.some(stillOpen)) {
        lines.push(...reportSprint(pages, sprint, subs, stillOpen));
        break;
      }
      lines.push(`next: sprint #${sprint.number} is done, all ${subs.length} sub-issues are closed: run the retro, then close #${sprint.number}`);
    } catch (e) {
      // With a done sprint already found, that is still worth saying; with nothing found, fail.
      if (!lines.length) throw e;
      return [...lines, `next: could not read sprint #${sprint.number} (${failure(e)}); run: node scripts/worktree.mjs next`];
    }
  }
  if (unread.length) lines.push(`      also open: ${unread.map((s) => `sprint #${s.number}`).join(", ")} (the lowest number that is not done is current)`);

  // Extra reads the ticket does not need, so a failure here is a note and never loses the ticket.
  try {
    lines.push(...reportUnplanned(pages, [...inPlan, ...unread.flatMap(subIssues)], stillOpen));
  } catch (e) {
    lines.push(`      could not read which open issues are in no open sprint (${failure(e)})`);
  }
  return lines;
}

/**
 * Assign the ticket to the authenticated user. REST silently ignores `@me`, so the real login is
 * sent and the answer is checked. Returns `{ ok, login }`, or `{ ok: false, reason }`.
 */
export function claim({ get, post, remove }, issue) {
  const { login } = get("user");
  const ticket = get(repoRoute(`issues/${issue}`));
  if (ticket.pull_request) return { ok: false, reason: `#${issue} is a pull request, not an issue` };
  if (ticket.state !== "open") return { ok: false, reason: `#${issue} is ${ticket.state}` };
  const taken = (who) => ({ ok: false, reason: `#${issue} is already claimed by ${who.join(", ")}` });
  const holders = logins(ticket);
  if (holders.length && !holders.includes(login)) return taken(holders);

  const route = repoRoute(`issues/${issue}/assignees`);
  const field = [`assignees[]=${login}`];
  const after = logins(post(route, field));
  if (!after.includes(login)) throw new Error(`GitHub did not record ${login} on #${issue} (assignees: ${after.join(", ") || "none"})`);
  // POST adds, it does not replace: a login that was not there a moment ago claimed it at the same time.
  const rivals = after.filter((l) => l !== login && !holders.includes(l));
  if (rivals.length) {
    remove(route, field);
    return taken(rivals);
  }
  return { ok: true, login };
}
