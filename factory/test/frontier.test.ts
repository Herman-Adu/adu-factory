import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";

import { checkConventions, issueOfBranch } from "../src/conventions.ts";
import { classifyBlockers, isUnblocked } from "../src/frontier.ts";
import { checkIntake, type IssueFacts } from "../src/intake.ts";
import { ConfigSchema } from "../src/schemas.ts";

const config = ConfigSchema.parse(JSON.parse(fs.readFileSync(new URL("../config.json", import.meta.url), "utf8")));

describe("frontier", () => {
  it("a blocker counts as merged only when a merged PR's branch names it", () => {
    const merged = [{ number: 10, headRef: "feat/1-seed-a" }];
    const s = classifyBlockers([{ number: 1, state: "closed" }], merged);
    assert.deepEqual(s, [{ blocker: 1, status: "merged", pr: 10 }]);
    assert.equal(isUnblocked(s), true);
  });

  it("an open blocker blocks", () => {
    assert.equal(isUnblocked(classifyBlockers([{ number: 1, state: "open" }], [])), false);
  });

  it("closed with no matching merged PR is reported, never guessed", () => {
    const s = classifyBlockers([{ number: 1, state: "closed" }], [{ number: 10, headRef: "some-random-branch" }]);
    assert.equal(s[0]?.status, "unmatched");
    assert.equal(isUnblocked(s), false);
  });

  it("one blocker does not match another's branch (1 vs 11)", () => {
    const s = classifyBlockers([{ number: 1, state: "closed" }], [{ number: 10, headRef: "feat/11-other" }]);
    assert.equal(s[0]?.status, "unmatched");
  });

  it("a ticket with no blockers is unblocked", () => {
    assert.equal(isUnblocked(classifyBlockers([], [])), true);
  });
});

describe("intake", () => {
  const ok: IssueFacts = {
    number: 5, state: "open", isPullRequest: false,
    labels: ["ready-for-factory", "surface:contract"],
    body: "Parent spec: #2\n\n## Acceptance criteria\n- [ ] it works",
    parentIssueUrl: null, comments: [],
  };

  it("accepts a well-formed ticket", () => assert.deepEqual(checkIntake(ok, config), []));

  it("reports every problem at once", () => {
    const problems = checkIntake({ ...ok, state: "closed", labels: [], body: "do the thing" }, config);
    assert.equal(problems.length, 5);
  });

  it("refuses a ticket labelled for both the work chain and the factory", () => {
    const problems = checkIntake({ ...ok, labels: ["ready-for-factory", "ready-for-agent", "surface:contract"] }, config);
    assert.match(problems.join(), /labelled for both the work chain and the factory; keep one/);
  });

  it("takes several surfaces, and refuses none and an unknown one", () => {
    assert.deepEqual(checkIntake({ ...ok, labels: ["ready-for-factory", "surface:ui", "surface:docs"] }, config), []);
    assert.match(checkIntake({ ...ok, labels: ["ready-for-factory"] }, config).join(), /at least one/);
    assert.match(checkIntake({ ...ok, labels: ["ready-for-factory", "surface:nope"] }, config).join(), /not one of/);
  });

  it("accepts a native parent when the body names none", () => {
    const body = "## Acceptance criteria\n- [ ] it works";
    assert.match(checkIntake({ ...ok, body }, config).join(), /parent spec link/);
    const native = "https://api.github.com/repos/Herman-Adu/adu-dev/issues/2";
    assert.deepEqual(checkIntake({ ...ok, body, parentIssueUrl: native }, config), []);
  });

  it("refuses a pull request", () => {
    assert.match(checkIntake({ ...ok, isPullRequest: true }, config).join(), /pull request/);
  });
});

describe("conventions", () => {
  it("parses the issue out of a conforming branch only", () => {
    assert.equal(issueOfBranch("feat/12-add-thing"), 12);
    assert.equal(issueOfBranch("add-thing"), null);
    assert.equal(issueOfBranch("feat/x-add-thing"), null);
  });

  it("flags a bad title and a bad branch", () => {
    assert.equal(checkConventions("feat: add a thing", "feat/3-add-a-thing").length, 0);
    assert.equal(checkConventions("Add a thing", "my-branch").length, 2);
  });
});
