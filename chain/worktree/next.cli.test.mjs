// `worktree.mjs next` and `claim` as a station runs them. `gh` is answered by a preload from a
// table of routes, so no network: an unexpected call fails the test.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "../test-kit.mjs";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "worktree.mjs");

let base;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "next-cli-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: base });
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

/** Run the engine with `routes`: substring of the gh call -> the JSON it prints. First match wins. */
function run(routes, ...args) {
  const preload = path.join(base, "fake-gh.mjs");
  fs.writeFileSync(
    preload,
    `import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const real = cp.execFileSync;
const routes = ${JSON.stringify(routes)};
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

const sprint = (number) => ({ number, title: `sprint ${number}` });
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
    expect(res.stdout.trim()).toBe("next: sprint #100 is done, all 2 sub-issues are closed");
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
    const routes = [["labels=sprint", [sprint(200), sprint(100), { number: 50, pull_request: {} }]], ["issues/100/sub_issues", [ticket(7)]], unblocked];
    const res = run(routes, "next");
    expect(res.stdout).toContain("(sprint #100)");
    expect(res.stdout).toContain("also open: sprint #200");
  });

  it("says how to mark a sprint when none is open", () => {
    const res = run([["labels=sprint", []]], "next");
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("next: no open issue labelled `sprint`");
  });

  it("a sprint with no sub-issues is not done", () => {
    const res = run(world([]), "next");
    expect(res.stdout.trim()).toBe("next: sprint #100 has no sub-issues");
  });
});

describe("worktree.mjs next right after a merge", () => {
  it("counts the finished issue as closed, as a ticket and as a blocker", async () => {
    const { nextTicket } = await import("./next.mjs");
    const subs = [ticket(7), ticket(8)];
    const pages = (route) => (route.includes("labels=") ? [sprint(100)] : route.includes("sub_issues") ? subs : route.includes("/issues/8/") ? [{ number: 7, state: "open" }] : []);
    expect(nextTicket({ pages }, { finished: "7" })).toContain("      start-work #8");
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
