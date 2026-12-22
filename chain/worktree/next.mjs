// What to work on next, and claiming it. A sprint is an open issue labelled `sprint`; its
// sub-issues, in order, are the plan. Nothing is stored: every answer is read from GitHub. `gh`
// comes in from the caller (`get` one object, `pages` a whole list, `post` and `remove` writes).

export const SPRINT_LABEL = "sprint";
/** How many unplanned issues are named; the rest are counted. */
const UNPLANNED_NAMED = 10;

const repoRoute = (route) => `repos/{owner}/{repo}/${route}`;
const logins = (issue) => (issue.assignees ?? []).map((a) => a.login);

/** The first ready ticket of a sprint, or why none is. */
function firstReady(pages, { sprint, subs }, stillOpen) {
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
function unplanned(pages, plans, stillOpen) {
  // By URL, not number: a sub-issue can live in another repository.
  const planned = new Set(plans.flatMap(({ sprint, subs }) => [sprint, ...subs]).map((i) => i.html_url));
  const loose = pages(repoRoute("issues?state=open&per_page=100"))
    .filter((i) => !i.pull_request && stillOpen(i) && !planned.has(i.html_url))
    .sort((a, b) => b.number - a.number);
  if (!loose.length) return [];
  const names = loose.slice(0, UNPLANNED_NAMED).map((i) => `#${i.number}`).join(", ");
  const more = loose.length > UNPLANNED_NAMED ? ` and ${loose.length - UNPLANNED_NAMED} more` : "";
  return [`      in no open sprint: ${loose.length} open issue${loose.length === 1 ? "" : "s"} (${names}${more})`];
}

/**
 * Done sprints first (each to be closed), then the first ready ticket of the lowest-numbered sprint
 * that is not done, then what else is open.
 * @param {{ pages: (route: string) => any[] }} gh
 * @param {{ finished?: string }} [opts] the issue just merged: GitHub closes it a moment later, so it counts as closed
 * @returns {string[]} the lines to print
 */
export function nextTicket({ pages }, { finished } = {}) {
  const stillOpen = (i) => i.state === "open" && String(i.number) !== String(finished);
  const plans = pages(repoRoute(`issues?labels=${SPRINT_LABEL}&state=open&per_page=100`))
    .filter((i) => !i.pull_request)
    .sort((a, b) => a.number - b.number)
    .map((sprint) => ({ sprint, subs: pages(repoRoute(`issues/${sprint.number}/sub_issues?per_page=100`)) }));
  // An empty sprint is not done: it is still to be planned.
  const isDone = ({ subs }) => subs.length > 0 && !subs.some(stillOpen);
  const [current, ...later] = plans.filter((p) => !isDone(p));

  const lines = plans.filter(isDone).map(({ sprint, subs }) => `next: sprint #${sprint.number} is done, all ${subs.length} sub-issues are closed: run the retro, then close #${sprint.number}`);
  if (!plans.length) lines.push(`next: no open issue labelled \`${SPRINT_LABEL}\``);
  if (current) lines.push(...firstReady(pages, current, stillOpen));
  if (later.length) lines.push(`      also open: ${later.map(({ sprint }) => `sprint #${sprint.number}`).join(", ")} (the lowest number that is not done is current)`);
  return [...lines, ...unplanned(pages, plans, stillOpen)];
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
