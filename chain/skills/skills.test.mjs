import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "../test-kit.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const STATIONS = ["start-work", "make-pr", "resolve-review-suggestions", "finish-work"];

// What a repo that is not adu-dev would trip over: its verify steps, its routes, its hosts,
// its ports, its repo-specific skills. A station says "the repo's verify steps" instead.
const ADU_DEV_WORDING = [
  /adu-dev/i,
  /adu-cms/i,
  /notum/i,
  /boot-check/,
  /house-rules/,
  /house-review/,
  /skills:check/,
  /CONTENT_SOURCE/,
  /\.next\b/,
  /\bVercel\b/i,
  /\bStrapi\b/i,
  /:(3000|1337|4310)\b/,
  /`\/(work|services|platform|contact)`/,
  /work\.json/,
  /case stud/i,
  /forge-scene/,
  /npm run lint/,
];

const read = (name) => fs.readFileSync(path.join(here, name, "SKILL.md"), "utf8");

// One section of a skill, its line wrapping removed.
const sectionText = (text, pattern) => {
  expect(text).toMatch(pattern); // fails here if a heading is renamed or renumbered
  return text.match(pattern)[1].replace(/\s+/g, " ");
};

describe("the shipped station skills", () => {
  it.each(STATIONS)("%s exists with a name and description", (name) => {
    const text = read(name);
    expect(text).toMatch(new RegExp(`^---\\nname: ${name}\\n`));
    expect(text).toMatch(/\ndescription: /);
  });

  it.each(STATIONS)("%s carries no adu-dev wording", (name) => {
    const text = read(name);
    const hits = ADU_DEV_WORDING.filter((re) => re.test(text)).map(String);
    expect(hits).toEqual([]);
  });

  it("make-pr gives the review watch a deadline, and a missed review is unavailable, never clean", () => {
    const watch = sectionText(read("make-pr"), /\n## 5\.([\s\S]*?)\n## 6\./);
    expect(watch).toMatch(/20 minutes from the start of the watch/);
    expect(watch).toMatch(/`timeout_ms`/);
    expect(watch).toContain("dynamic/agents/copilot-pull-request-reviewer");
    expect(watch).toContain("Review unavailable: no review run for <sha>");
    expect(watch).toContain("Review unavailable: run for <sha> not completed");
    expect(watch).toContain("Review unavailable: could not watch the run for <sha>");
    expect(watch).toMatch(/one watch per push/);
    expect(watch).toContain("A failed, missing or unavailable review is never clean");
  });

  const reviewWait = /\n## Wait for the review of the new head([\s\S]*?)\n## Report/;

  it("resolve-review-suggestions waits a bounded time for the review of the new head", () => {
    const wait = sectionText(read("resolve-review-suggestions"), reviewWait);
    expect(wait).toContain("node scripts/worktree.mjs gate <pr> <sha>");
    expect(wait).toMatch(/20 minutes from the start of the watch/);
    expect(wait).toMatch(/`keep waiting`/);
    expect(wait).toMatch(/`never requested`/);
    expect(wait).toMatch(/`cannot tell`/);
    expect(wait).toContain("A head with no review is never clean");
  });

  it("resolve-review-suggestions loops on new threads, not on a note that cannot matter", () => {
    const wait = sectionText(read("resolve-review-suggestions"), reviewWait);
    expect(wait).toMatch(/run Phases 3 to 7 again/);
    expect(wait).toContain("could let a bad merge through, block a good one, or happen in normal use");
    expect(wait).toMatch(/report what it said and why you left it/);
  });

  it("make-pr opens the PR as a draft", () => {
    expect(read("make-pr")).toMatch(/title, head, base=main, body, draft=true/);
  });

  it("resolve-review-suggestions hands to finish-work only from a reviewed head with no unresolved thread", () => {
    const next = sectionText(read("resolve-review-suggestions"), /\n## Next station([\s\S]*)$/);
    expect(next).toContain("`finish-work` is next only once the review of the current head is in with no unresolved thread");
    expect(next).toContain("Leave the PR a draft");
  });

  it.each(STATIONS)("%s names no verify station", (name) => {
    expect(read(name)).not.toContain("/verify");
    expect(read(name)).not.toContain("verify` station");
  });

  it("finish-work marks the PR ready, then waits for the checks that start, and runs no verify locally", () => {
    const text = read("finish-work");
    const ready = text.indexOf("markPullRequestReadyForReview");
    const checks = text.indexOf("node scripts/worktree.mjs checks");
    const merge = text.indexOf("pulls/<n>/merge");
    expect(ready > 0 && checks > ready && merge > checks).toBe(true);
    expect(text).not.toContain("npm run verify");
    expect(text).toContain("Ready for review"); // what a cloud session asks the owner to press
    expect(text).toContain("node scripts/worktree.mjs rungs <n>");
  });

  it("finish-work updates a behind branch while still a draft, and brings the worktree with it", () => {
    const text = read("finish-work");
    const update = text.indexOf("/update-branch");
    expect(update > 0 && update < text.indexOf("markPullRequestReadyForReview")).toBe(true);
    expect(text).toContain("behind_by");
    expect(text.slice(update)).toContain("pull --ff-only");
  });

  it("finish-work waits for the skipped row only on a draft: updating a ready PR runs verify", () => {
    const text = read("finish-work");
    expect(text).toMatch(/On a draft only, before marking\s+ready, wait/);
    expect(text).toMatch(/already ready \(a retry\) goes straight to polling the checks/);
  });

  it("the set is exactly the stations: a repo-specific skill does not ship by accident", () => {
    const dirs = fs.readdirSync(here, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    expect(dirs.sort()).toEqual([...STATIONS].sort());
  });
});
