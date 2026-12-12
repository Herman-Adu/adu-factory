import { describe, expect, it } from "../test-kit.mjs";

import { decide } from "./stophook.mjs";

const line = (o) => JSON.stringify(o);
const user = (text) => line({ type: "user", message: { role: "user", content: text } });
const asst = (text) => line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const skill = (name) => line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Skill", input: { skill: name } }] } });
const toolResult = () => line({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } });
const monitor = (command) => line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Monitor", input: { command } }] } });
const watch = () => monitor("gh api -X GET repos/o/r/actions/runs # Running Copilot Code Review");
const push = () => line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: "git push -u origin feat/1-x" } }] } });
const psPush = () => line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "PowerShell", input: { command: "git push -u origin feat/1-x" } }] } });
const cmd = (n) => user(`<command-message>${n}</command-message>\n<command-name>/${n}</command-name>`);
const t = (...ls) => ls.join("\n");

describe("decide", () => {
  it("blocks a station turn whose final message lacks the header", () => {
    const v = decide(t(cmd("make-pr"), watch(), toolResult(), asst("PR opened.")));
    expect(v.block).toBe(true);
    expect(v.reason).toMatch(/rungs <issue>/);
  });

  it("allows a station turn that ends with the header", () => {
    expect(decide(t(cmd("make-pr"), watch(), asst("done\n\nRungs for Issue 84   ← next: resolve-review-suggestions"))).block).toBe(false);
  });

  it("blocks a make-pr turn that pushed but never started the review watch", () => {
    const v = decide(t(cmd("make-pr"), push(), asst("done\n\nRungs for Issue 84   ← next: resolve-review-suggestions")));
    expect(v.block).toBe(true);
    expect(v.reason).toMatch(/review watch/);
  });

  it("blocks a make-pr turn that pushed through PowerShell without a watch", () => {
    const v = decide(t(cmd("make-pr"), psPush(), asst("Rungs for Issue 84")));
    expect(v.block).toBe(true);
    expect(v.reason).toMatch(/review watch/);
    expect(v.reason).toMatch(/copilot-pull-request-reviewer/);
  });

  it("counts a watch that picks the review run by its path alone", () => {
    const byPath = monitor('gh api ... --jq \'.workflow_runs[]|select(.path=="dynamic/agents/copilot-pull-request-reviewer")\'');
    expect(decide(t(cmd("make-pr"), push(), byPath, asst("Rungs for Issue 84"))).block).toBe(false);
  });

  it("does not count a Monitor on something else as the review watch", () => {
    expect(decide(t(cmd("make-pr"), push(), monitor("tail -f build.log"), asst("Rungs for Issue 84"))).block).toBe(true);
  });

  it("exempts a make-pr turn that aborted before pushing, but still wants the rung block", () => {
    expect(decide(t(cmd("make-pr"), asst("switch to a feature branch\n\nRungs for Issue 84"))).block).toBe(false);
    const v = decide(t(cmd("make-pr"), asst("switch to a feature branch")));
    expect(v.block).toBe(true);
    expect(v.reason).toMatch(/rungs <issue>/);
  });

  it("does not require the watch from other stations", () => {
    expect(decide(t(cmd("resolve-review-suggestions"), asst("Rungs for Issue 84"))).block).toBe(false);
  });

  it("catches a station run through the Skill tool", () => {
    expect(decide(t(user("please"), skill("resolve-review-suggestions"), toolResult(), asst("passed"))).block).toBe(true);
  });

  it("allows ordinary chat", () => {
    expect(decide(t(user("what is a rung?"), asst("A step."))).block).toBe(false);
  });

  it("ignores a command tag quoted in assistant prose", () => {
    expect(decide(t(user("explain the hook"), asst("It looks for <command-name>/make-pr</command-name> in the user record."))).block).toBe(false);
  });

  it("wants the block from finish-work too", () => {
    expect(decide(t(cmd("finish-work"), asst("merged"))).block).toBe(true);
    expect(decide(t(cmd("finish-work"), asst("merged\n\nRungs for Issue 84   ← next: none"))).block).toBe(false);
  });

  it("verify is no longer a station", () => {
    expect(decide(t(user("check it"), skill("verify"), toolResult(), asst("passed"))).block).toBe(false);
  });

  it("only looks at the current turn", () => {
    expect(decide(t(cmd("implement"), asst("x"), user("thanks, unrelated question"), asst("answer"))).block).toBe(false);
  });

  it("never loops once the hook already re-prompted", () => {
    expect(decide(t(cmd("make-pr"), asst("no block")), { stopHookActive: true }).block).toBe(false);
  });
});
