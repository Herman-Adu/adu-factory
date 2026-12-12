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

  const gateCheck = /\n## Check the gate on the new head([\s\S]*?)\n## Report/;

  it("resolve-review-suggestions checks the gate once and never waits for or asks for a re-review", () => {
    const check = sectionText(read("resolve-review-suggestions"), gateCheck);
    expect(check).toContain("node scripts/worktree.mjs gate <pr> <sha>");
    expect(check).toMatch(/Do \*\*not\*\* wait for, or ask for, a re-review/);
    expect(check).toContain("ok (fix-only since reviewed <sha>)");
    expect(check).toContain("never yours");
    expect(/Monitor|timeout_ms/.test(check)).toBe(false);
  });

  it("resolve-review-suggestions acts on a note that could matter, and never loops for another review", () => {
    const check = sectionText(read("resolve-review-suggestions"), gateCheck);
    expect(check).toContain("could let a bad merge through, block a good one, or happen in normal use");
    expect(check).toMatch(/report what it said and why you left it/);
    expect(check).toMatch(/Never loop back for another review/);
  });

  it("make-pr opens the PR as a draft", () => {
    expect(read("make-pr")).toMatch(/title, head, base=main, body, draft=true/);
  });

  it("resolve-review-suggestions hands to finish-work only from a gate-cleared head with no unresolved thread", () => {
    const next = sectionText(read("resolve-review-suggestions"), /\n## Next station([\s\S]*)$/);
    expect(next).toContain("`finish-work` is next only once the gate clears the current head with no unresolved thread");
    expect(next).toContain("Leave the PR a draft");
  });

  it.each(STATIONS)("%s names no verify station", (name) => {
    expect(read(name)).not.toContain("/verify");
    expect(read(name)).not.toContain("verify` station");
  });

  // The order (ready, checks, gate, merge), the update of a behind branch and every refusal are tested
  // against the code in finish.test.mjs. The skill must not grow a second copy of those rules.
  it("finish-work calls the finish command and carries none of its rules", () => {
    const text = read("finish-work");
    expect(text).toContain("node scripts/worktree.mjs finish <issue>");
    for (const rule of ["markPullRequestReadyForReview", "/update-branch", "pulls/<n>/merge", "worktree.mjs checks", "worktree.mjs gate", "npm run verify"]) {
      expect(text).not.toContain(rule);
    }
    expect(text).toContain("rung block");
  });

  it("the set is exactly the stations: a repo-specific skill does not ship by accident", () => {
    const dirs = fs.readdirSync(here, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    expect(dirs.sort()).toEqual([...STATIONS].sort());
  });
});
