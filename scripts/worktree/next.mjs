// What to work on next, and claiming it. A sprint is an open issue labelled `sprint`; its
// sub-issues, in order, are the plan. Nothing is stored: every answer is read from GitHub. `gh`
// comes in from the caller (`get` one object, `pages` a whole list, `post` and `remove` writes).

export const SPRINT_LABEL = "sprint";

const repoRoute = (route) => `repos/{owner}/{repo}/${route}`;
const logins = (issue) => (issue.assignees ?? []).map((a) => a.login);

/**
 * @param {{ pages: (route: string) => any[] }} gh
 * @param {{ finished?: string }} [opts] the issue just merged: GitHub closes it a moment later, so it counts as closed
 * @returns {string[]} the lines to print
 */
export function nextTicket({ pages }, { finished } = {}) {
  const sprints = pages(repoRoute(`issues?labels=${SPRINT_LABEL}&state=open&per_page=100`))
    .filter((i) => !i.pull_request)
    .sort((a, b) => a.number - b.number);
  const [sprint, ...others] = sprints;
  if (!sprint) return [`next: no open issue labelled \`${SPRINT_LABEL}\``];
  const also = others.length ? [`      also open: ${others.map((s) => `sprint #${s.number}`).join(", ")} (the lowest number is current)`] : [];

  const stillOpen = (i) => i.state === "open" && String(i.number) !== String(finished);
  const subs = pages(repoRoute(`issues/${sprint.number}/sub_issues?per_page=100`));
  const report = (...lines) => [...lines, ...also];
  if (!subs.length) return report(`next: sprint #${sprint.number} has no sub-issues`);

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
    return report(
      // A title is its author's text: whitespace is flattened so it cannot add lines.
      `next: #${t.number} ${t.title.replace(/\s+/g, " ")}  (sprint #${sprint.number})`,
      `      ${t.html_url}`,
      `      ${t.comments} comment${t.comments === 1 ? "" : "s"}`,
      `      start-work #${t.number}`,
    );
  }
  if (waiting.length) return report(`next: no ticket in sprint #${sprint.number} is ready`, ...waiting);
  return report(`next: sprint #${sprint.number} is done, all ${subs.length} sub-issues are closed`);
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
