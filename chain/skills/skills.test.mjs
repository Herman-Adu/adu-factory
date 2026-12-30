import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "../test-kit.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const STATIONS = ["start-work", "make-pr", "resolve-review-suggestions", "finish-work", "factory"];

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

  it("make-pr starts no review watch and ends on the manual-review line", () => {
    const step = sectionText(read("make-pr"), /\n## 5\.([\s\S]*?)\n## 6\./);
    expect(step).toMatch(/starts no Monitor/);
    expect(step).toContain("PR is a draft, no review requested");
    expect(step).not.toMatch(/timeout_ms|deadline/i);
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

  it("start-work reads the body and comments, then claims the ticket before cutting the worktree", () => {
    const text = read("start-work");
    const step = sectionText(text, /\n## 2\. Read and claim the ticket([\s\S]*?)\n## 3\./);
    expect(step).toContain("issues/<n>/comments");
    expect(step).toContain("node scripts/worktree.mjs claim <n>");
    expect(text.indexOf("worktree.mjs claim")).toBeLessThan(text.indexOf("worktree.mjs create"));
  });

  it("start-work claims and sets up a reused worktree as it does a new one", () => {
    const text = read("start-work");
    expect(sectionText(text, /\n## 1\. Branch name([\s\S]*?)\n## 2\./)).toMatch(/already has a worktree.*reuse it: run steps 2, 3 and 4/);
    const step = sectionText(text, /\n## 3\. Create the worktree([\s\S]*?)\n## 4\./);
    expect(step).toMatch(/already has a worktree.*stops its dev server.*keeps every `copy` file that is there.*runs `postSetup` again/);
  });

  it("start-work claims a no-diff ticket and makes no worktree for it", () => {
    const step = sectionText(read("start-work"), /\n## 2\. Read and claim the ticket([\s\S]*?)\n## 3\./);
    expect(step).toMatch(/`no-diff`.*once claimed skip steps 3 and 4/);
  });

  it("start-work starts only what the ticket needs, and reports what it skipped and how to start it", () => {
    const step = sectionText(read("start-work"), /\n## 4\. Servers([\s\S]*?)\n## 5\./);
    expect(step).toMatch(/Scripts, guards, docs, CI, the chain \| no \| no \|/);
    expect(step).toMatch(/App code, .* \| yes \| no \|/);
    expect(step).toMatch(/How the containers are built or run.* \| as needed \| yes \|/);
    expect(step).toMatch(/Unclear from the ticket: dev servers yes, environment no/);
    expect(step).toMatch(/Only an `environment`.*stands in for the dev servers/);
    expect(step).toContain("Servers: none (scripts only)");
  });

  it("make-pr does not open the PR while a changed app was never seen running", () => {
    const step = sectionText(read("make-pr"), /\n## 2\.([\s\S]*?)\n## 3\./);
    expect(step).toMatch(/`app: missing`.*check the pages/);
  });

  it("make-pr records an out-of-scope finding on the ticket it affects before it reports", () => {
    const step = sectionText(read("make-pr"), /\n## 6\.([\s\S]*)$/);
    expect(step).toMatch(/out of this ticket's scope/);
    expect(step).toMatch(/comment on the ticket it affects/);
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
