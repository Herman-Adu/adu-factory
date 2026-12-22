// `worktree.mjs next` and `claim` as a station runs them. `gh` is answered by a preload from a
// table of routes, so no network: an unexpected call fails the test.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "../test-kit.mjs";
import { reportNext } from "./next.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");

let base;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "next-cli-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: base });
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

/** Run the engine with `routes`: substring of the gh call -> the JSON it prints. First match wins; no open issue unless a route says so. */
function run(routes, ...args) {
  const preload = path.join(base, "fake-gh.mjs");
  fs.writeFileSync(
    preload,
    `import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const real = cp.execFileSync;
const routes = ${JSON.stringify([...routes, ["issues?state=open", []]])};
cp.execFileSync = (cmd, args, opts) => {
  if (cmd !== "gh") return real(cmd, args, opts);
  const call = args.join(" ");
  const hit = routes.find(([part]) => call.includes(part));
  if (!hit) throw new Error("unexpected gh " + call);
  return JSON.stringify(args.includes("--slurp") ? [hit[1]] : hit[1]);
};
syncBuiltinESMExports();
`,
  );
  return spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, ENGINE, ...args], { cwd: base, encoding: "utf8" });
}

const sprint = (number) => ({ number, title: `sprint ${number}`, state: "open", html_url: `https://github.com/o/r/issues/${number}` });
const ticket = (number, extra = {}) => ({ number, title: `feat: ticket ${number}`, state: "open", assignees: [], comments: 0, html_url: `https://github.com/o/r/issues/${number}`, ...extra });
const unblocked = ["/dependencies/blocked_by", []];
const world = (subIssues, ...blocked) => [["labels=sprint", [sprint(100)]], ["issues/100/sub_issues", subIssues], ...blocked, unblocked];

describe("worktree.mjs next", () => {
  it("prints number, title, URL, comment count and the start-work line of the first ready sub-issue", () => {
    const res = run(world([ticket(7, { comments: 3 }), ticket(8)]), "next");
    expect(res.status).toBe(0);
    expect(res.stdout.trimEnd().split("\n")).toEqual([
      "next: #7 feat: ticket 7  (sprint #100)",
      "      https://github.com/o/r/issues/7",
      "      3 comments",
      "      start-work #7",
    ]);
  });

  it("skips closed, assigned and blocked tickets, in sub-issue order", () => {
    const subs = [ticket(9, { state: "closed" }), ticket(8, { assignees: [{ login: "ann" }] }), ticket(6), ticket(5)];
    const res = run(world(subs, ["issues/6/dependencies/blocked_by", [{ number: 3, state: "open" }]]), "next");
    expect(res.stdout).toContain("start-work #5");
    expect(res.stdout).not.toMatch(/start-work #[689]\b/);
  });

  it("a closed blocker does not block", () => {
    const res = run(world([ticket(6)], ["issues/6/dependencies/blocked_by", [{ number: 3, state: "closed" }]]), "next");
    expect(res.stdout).toContain("start-work #6");
  });

  it("says plainly that the sprint is done", () => {
    const res = run(world([ticket(7, { state: "closed" }), ticket(8, { state: "closed" })]), "next");
    expect(res.stdout.trim()).toBe("next: sprint #100 is done, all 2 sub-issues are closed: run the retro, then close #100");
  });

  it("rolls over a done sprint to the first ready ticket of the next open one, and says to close the done one", () => {
    const routes = [
      ["labels=sprint", [sprint(300), sprint(200), sprint(100)]],
      ["issues/100/sub_issues", [ticket(6, { state: "closed" }), ticket(7, { state: "closed" })]],
      ["issues/200/sub_issues", [ticket(8, { state: "closed" }), ticket(9)]],
      ["issues/300/sub_issues", [ticket(10)]],
      unblocked,
    ];
    const res = run(routes, "next");
    expect(res.stdout.trimEnd().split("\n")).toEqual([
      "next: sprint #100 is done, all 2 sub-issues are closed: run the retro, then close #100",
      "next: #9 feat: ticket 9  (sprint #200)",
      "      https://github.com/o/r/issues/9",
      "      0 comments",
      "      start-work #9",
      "      also open: sprint #300 (the lowest number that is not done is current)",
    ]);
  });

  it("does not roll over while the current sprint still has a ticket that waits", () => {
    const routes = [
      ["labels=sprint", [sprint(100), sprint(200)]],
      ["issues/100/sub_issues", [ticket(7, { assignees: [{ login: "ann" }] })]],
      ["issues/200/sub_issues", [ticket(8)]],
      unblocked,
    ];
    const res = run(routes, "next");
    expect(res.stdout).toContain("next: no ticket in sprint #100 is ready");
    expect(res.stdout).not.toContain("start-work");
  });

  it("with open tickets but none ready, names why each waits and does not call the sprint done", () => {
    const res = run(world([ticket(7, { assignees: [{ login: "ann" }] }), ticket(8)], ["issues/8/dependencies/blocked_by", [{ number: 7, state: "open" }]]), "next");
    expect(res.stdout.trimEnd().split("\n")).toEqual([
      "next: no ticket in sprint #100 is ready",
      "      #7 claimed by ann",
      "      #8 blocked by #7",
    ]);
  });

  it("with several open sprint issues the lowest number is current, and the others are named", () => {
    const routes = [["labels=sprint", [sprint(200), sprint(100), { number: 50, pull_request: {} }]], ["issues/100/sub_issues", [ticket(7)]], ["issues/200/sub_issues", []], unblocked];
    const res = run(routes, "next");
    expect(res.stdout).toContain("(sprint #100)");
    expect(res.stdout).toContain("also open: sprint #200");
  });

  it("says how to mark a sprint when none is open", () => {
    const res = run([["labels=sprint", []]], "next");
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("next: no open issue labelled `sprint`");
  });

  it("names the open issues in no open sprint, newest first, and leaves out pull requests and planned ones", () => {
    const open = [sprint(100), sprint(200), ticket(7), ticket(8), ticket(41), ticket(43), ticket(42, { pull_request: {} })];
    const routes = [
      ["labels=sprint", [sprint(100), sprint(200)]],
      ["issues/100/sub_issues", [ticket(7)]],
      ["issues/200/sub_issues", [ticket(8)]],
      ["issues?state=open", open],
      unblocked,
    ];
    const res = run(routes, "next");
    expect(res.stdout).toContain("start-work #7");
    expect(res.stdout.trimEnd().split("\n").at(-1)).toBe("      in no open sprint: 2 open issues (#43, #41)");
  });

  it("counts every unplanned issue but names only the ten newest", () => {
    const open = Array.from({ length: 12 }, (_, i) => ticket(i + 1));
    const res = run([["labels=sprint", []], ["issues?state=open", open]], "next");
    expect(res.stdout.trimEnd().split("\n")).toEqual([
      "next: no open issue labelled `sprint`",
      "      in no open sprint: 12 open issues (#12, #11, #10, #9, #8, #7, #6, #5, #4, #3 and 2 more)",
    ]);
  });

  it("names unplanned issues when every sprint is done", () => {
    const res = run(world([ticket(7, { state: "closed" })], ["issues?state=open", [sprint(100), ticket(41)]]), "next");
    expect(res.stdout.trimEnd().split("\n").at(-1)).toBe("      in no open sprint: 1 open issue (#41)");
  });

  it("a sprint with no sub-issues is not done", () => {
    const res = run(world([]), "next");
    expect(res.stdout.trim()).toBe("next: sprint #100 has no sub-issues");
  });
});

describe("worktree.mjs next right after a merge", () => {
  it("counts the finished issue as closed, as a ticket and as a blocker", () => {
    const subs = [ticket(7), ticket(8)];
    const pages = (route) => (route.includes("labels=") ? [sprint(100)] : route.includes("sub_issues") ? subs : route.includes("/issues/8/") ? [{ number: 7, state: "open" }] : []);
    expect(reportNext({ pages }, { finished: "7" })).toContain("      start-work #8");
  });

  it("does not list the finished issue as unplanned", () => {
    const pages = (route) => (route.includes("issues?state=open") ? [ticket(7), ticket(41)] : []);
    expect(reportNext({ pages }, { finished: "7" }).at(-1)).toBe("      in no open sprint: 1 open issue (#41)");
  });
});

describe("reportNext reads", () => {
  /** `pages` over a table: substring of the route -> the list, or an Error to throw. */
  const reader = (table) => ({
    pages: (route) => {
      const answer = table.find(([part]) => route.includes(part))?.[1] ?? [];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  const two = ["labels=sprint", [sprint(100), sprint(200)]];
  const ready = ["issues/100/sub_issues", [ticket(7)]];

  const unreadable = [{ what: "the open issues", part: "issues?state=open" }, { what: "a later sprint", part: "issues/200/sub_issues" }];
  it.each(unreadable)("still prints the ticket when $what cannot be read, and says the count is missing", ({ part }) => {
    const lines = reportNext(reader([two, ready, [part, new Error("HTTP 502")]]));
    expect(lines).toContain("      start-work #7");
    expect(lines.at(-1)).toBe("      could not read which open issues are in no open sprint (HTTP 502)");
  });

  const lost = [{ what: "sub-issues", part: "issues/200/sub_issues" }, { what: "blockers", part: "issues/8/dependencies/blocked_by" }];
  it.each(lost)("still says a sprint is done when the next one's $what cannot be read", ({ part }) => {
    const done = ["issues/100/sub_issues", [ticket(7, { state: "closed" })]];
    const lines = reportNext(reader([two, done, [part, new Error("HTTP 502")], ["issues/200/sub_issues", [ticket(8)]]]));
    expect(lines).toEqual([
      "next: sprint #100 is done, all 1 sub-issues are closed: run the retro, then close #100",
      "next: could not read sprint #200 (HTTP 502); run: node scripts/worktree.mjs next",
    ]);
  });

  it("fails when the first sprint cannot be read: there is nothing to say", () => {
    expect(() => reportNext(reader([two, ["issues/100/sub_issues", new Error("HTTP 502")]]))).toThrow(/HTTP 502/);
  });

  it("a planned ticket in another repository does not hide the local issue with its number", () => {
    const foreign = ticket(41, { html_url: "https://github.com/o/other/issues/41" });
    const lines = reportNext(reader([two, ["issues/100/sub_issues", [ticket(7), foreign]], ["issues?state=open", [ticket(7), ticket(41)]]]));
    expect(lines.at(-1)).toBe("      in no open sprint: 1 open issue (#41)");
  });

  it("stops at an empty sprint after a done one: it is still to be planned", () => {
    const lines = reportNext(reader([["labels=sprint", [sprint(100), sprint(200), sprint(300)]], ["issues/100/sub_issues", [ticket(7, { state: "closed" })]], ["issues/300/sub_issues", [ticket(9)]]]));
    expect(lines).toContain("next: sprint #200 has no sub-issues");
    expect(lines).not.toContain("      start-work #9");
  });
});

describe("worktree.mjs claim", () => {
  const me = ["api user", { login: "ann" }];

  it("assigns the real login and reports it", () => {
    const res = run([me, ["issues/7/assignees -f assignees[]=ann", { assignees: [{ login: "ann" }] }], ["issues/7", ticket(7)]], "claim", "7");
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("claimed #7 for ann");
  });

  it("refuses a ticket someone else holds, without writing", () => {
    const res = run([me, ["issues/7", ticket(7, { assignees: [{ login: "bob" }] })]], "claim", "7");
    expect(res.status).toBe(3);
    expect(res.stderr).toMatch(/#7 is already claimed by bob/);
  });

  const refused = [{ what: "closed", over: { state: "closed" } }, { what: "a pull request", over: { pull_request: {} } }];
  it.each(refused)("refuses a ticket that is $what, without writing", ({ what, over }) => {
    const res = run([me, ["issues/7", ticket(7, over)]], "claim", "7");
    expect(res.status).toBe(3);
    expect(res.stderr).toContain(`#7 is ${what}`);
  });

  it("backs out and refuses when someone else claimed at the same moment", () => {
    const both = { assignees: [{ login: "bob" }, { login: "ann" }] };
    const res = run([me, ["-X DELETE repos/{owner}/{repo}/issues/7/assignees -f assignees[]=ann", {}], ["issues/7/assignees", both], ["issues/7", ticket(7)]], "claim", "7");
    expect(res.status).toBe(3);
    expect(res.stderr).toMatch(/#7 is already claimed by bob/);
  });

  it("fails when GitHub did not record the assignee", () => {
    const res = run([me, ["issues/7/assignees", { assignees: [] }], ["issues/7", ticket(7)]], "claim", "7");
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/did not record ann/);
  });
});
