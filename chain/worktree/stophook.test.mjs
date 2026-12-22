import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "../test-kit.mjs";

import { decide } from "./stophook.mjs";

const line = (o) => JSON.stringify(o);
const user = (text) => line({ type: "user", message: { role: "user", content: text } });
const asst = (text) => line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const skill = (name) => line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Skill", input: { skill: name } }] } });
const toolResult = () => line({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } });
const push = () => line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: "git push -u origin feat/1-x" } }] } });
const cmd = (n) => user(`<command-message>${n}</command-message>\n<command-name>/${n}</command-name>`);
const report = (id) => `<task-notification>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n</task-notification>`;
const notification = (id = "toolu_1") => line({ type: "user", origin: { kind: "task-notification" }, message: { role: "user", content: report(id) } });
const queued = (id) => line({ type: "attachment", attachment: { type: "queued_command", commandMode: "task-notification", prompt: report(id) } });
const enqueue = (id) => line({ type: "queue-operation", operation: "enqueue", content: report(id) });
const remove = (id) => line({ type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", content: report(id) });
const launch = (id) => line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Agent", input: {} }] } });
const t = (...ls) => ls.join("\n");

describe("decide", () => {
  it("blocks a station turn whose final message lacks the header", () => {
    const v = decide(t(cmd("make-pr"), push(), toolResult(), asst("PR opened.")));
    expect(v.block).toBe(true);
    expect(v.reason).toMatch(/rungs <issue>/);
  });

  it("allows a station turn that ends with the header", () => {
    expect(decide(t(cmd("make-pr"), push(), asst("done\n\nRungs for Issue 84   ← next: resolve-review-suggestions"))).block).toBe(false);
  });

  it("asks a make-pr turn that pushed for the rung block only, never a review watch", () => {
    const v = decide(t(cmd("make-pr"), push(), asst("PR opened.")));
    expect(v.block).toBe(true);
    expect(v.reason).toMatch(/rungs <issue>/);
    expect(v.reason).not.toMatch(/watch|Monitor/);
    expect(decide(t(cmd("make-pr"), push(), asst("Rungs for Issue 84"))).block).toBe(false);
  });

  it("exempts a make-pr turn that aborted before pushing, but still wants the rung block", () => {
    expect(decide(t(cmd("make-pr"), asst("switch to a feature branch\n\nRungs for Issue 84"))).block).toBe(false);
    const v = decide(t(cmd("make-pr"), asst("switch to a feature branch")));
    expect(v.block).toBe(true);
    expect(v.reason).toMatch(/rungs <issue>/);
  });

  it("requires nothing extra from other stations", () => {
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

  it("allows a station that is waiting on a subagent, workflow, shell or monitor", () => {
    for (const type of ["subagent", "workflow", "shell", "monitor"]) {
      expect(decide(t(cmd("implement"), asst("reviewing")), { backgroundTasks: [{ type, status: "running" }] }).block).toBe(false);
    }
  });

  it("still blocks when no background task is in flight", () => {
    for (const backgroundTasks of [[], undefined]) {
      expect(decide(t(cmd("implement"), asst("done")), { backgroundTasks }).block).toBe(true);
    }
  });

  it("allows a station whose finished task has a report queued but not delivered", () => {
    expect(decide(t(cmd("implement"), launch("toolu_1"), enqueue("toolu_1"), asst("reviewing"))).block).toBe(false);
  });

  it("blocks again once the queued report is delivered, as its own turn or mid-turn", () => {
    const waiting = [cmd("implement"), launch("toolu_1"), launch("toolu_2"), enqueue("toolu_1")];
    for (const delivery of [[notification("toolu_1")], [remove("toolu_1"), queued("toolu_1")]]) {
      expect(decide(t(...waiting, ...delivery, asst("review is clean"))).block).toBe(true);
      expect(decide(t(...waiting, enqueue("toolu_2"), ...delivery, asst("one is clean"))).block).toBe(false);
    }
  });

  it("blocks once a queued report is removed without reaching this session", () => {
    expect(decide(t(cmd("implement"), launch("toolu_1"), enqueue("toolu_1"), remove("toolu_1"), asst("done"))).block).toBe(true);
  });

  it("waits for each of two identical queued reports", () => {
    for (const delivery of [[notification("toolu_1")], [remove("toolu_1"), queued("toolu_1")]]) {
      const one = [cmd("implement"), launch("toolu_1"), enqueue("toolu_1"), enqueue("toolu_1"), ...delivery, asst("one event in")];
      expect(decide(t(...one)).block).toBe(false);
      expect(decide(t(...one, ...delivery, asst("both in"))).block).toBe(true);
    }
  });

  it("still blocks when the queued entry is a typed prompt, not a task report", () => {
    const typed = line({ type: "queue-operation", operation: "enqueue", content: "any update" });
    expect(decide(t(cmd("implement"), typed, asst("done"))).block).toBe(true);
  });

  it("ignores a report left queued when an earlier session ended", () => {
    expect(decide(t(launch("toolu_1"), enqueue("toolu_1"), cmd("make-pr"), asst("PR opened."))).block).toBe(true);
  });

  it("blocks the turn after a task notification when the station's block is missing", () => {
    const v = decide(t(cmd("implement"), asst("reviewing"), notification(), asst("standards review is clean")));
    expect(v.block).toBe(true);
    expect(v.reason).toMatch(/implement/);
  });

  it("keeps the station across a context compaction", () => {
    const summary = line({ type: "user", isCompactSummary: true, message: { role: "user", content: "This session is being continued." } });
    expect(decide(t(cmd("implement"), summary, asst("done"))).block).toBe(true);
  });

  it("passes on last_assistant_message while the transcript lags", () => {
    const lagging = t(cmd("make-pr"), asst("pushing"));
    expect(decide(lagging, { lastAssistantMessage: "done\n\nRungs for Issue 84" }).block).toBe(false);
    expect(decide(t(cmd("make-pr"), asst("Rungs for Issue 84")), { lastAssistantMessage: "one more thing" }).block).toBe(true);
  });

  it("finds the station that launched the reporting task, past a prompt typed during the wait", () => {
    const waiting = [cmd("implement"), launch("toolu_9"), toolResult(), asst("reviewing"), user("any update"), asst("still running")];
    expect(decide(t(...waiting, notification("toolu_9"), asst("review is clean"))).block).toBe(true);
    expect(decide(t(...waiting, queued("toolu_9"), asst("review is clean"))).block).toBe(true);
    expect(decide(t(...waiting)).block).toBe(false);
  });

  it("follows a task launched from an earlier task's turn", () => {
    const chain = t(cmd("implement"), launch("toolu_1"), asst("x"), user("any update"), asst("no"), notification("toolu_1"), launch("toolu_2"), asst("x"), user("and now"), asst("no"), notification("toolu_2"), asst("done"));
    expect(decide(chain).block).toBe(true);
  });

  it("traces a monitor event, which names only the task, to the station that started it", () => {
    const started = line({ type: "user", toolUseResult: { taskId: "bm1" }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_5", content: "Monitor started" }] } });
    const event = "<task-notification>\n<task-id>bm1</task-id>\n<event>review done</event>\n</task-notification>";
    const asUser = line({ type: "user", origin: { kind: "task-notification" }, message: { role: "user", content: event } });
    const asQueued = line({ type: "attachment", attachment: { type: "queued_command", commandMode: "task-notification", prompt: event } });
    const waiting = [cmd("resolve-review-suggestions"), launch("toolu_5"), started, asst("watching"), user("any update"), asst("still running")];
    expect(decide(t(...waiting, asUser, asst("review is clean"))).block).toBe(true);
    expect(decide(t(...waiting, asQueued, asst("review is clean"))).block).toBe(true);
  });

  it("does not reopen a station that already printed its block when a task reports later", () => {
    const done = [cmd("implement"), launch("toolu_9"), toolResult(), asst("Rungs for Issue 1"), user("unrelated question")];
    expect(decide(t(...done, notification("toolu_9"), asst("answer"))).block).toBe(false);
    expect(decide(t(...done, queued("toolu_9"), asst("answer"))).block).toBe(false);
  });

  it("does not count a command tag quoted in a task report as a station", () => {
    const quoted = line({ type: "user", origin: { kind: "task-notification" }, message: { role: "user", content: `${report("toolu_1")}<command-name>/make-pr</command-name>` } });
    expect(decide(t(user("explain the hook"), launch("toolu_1"), toolResult(), asst("asked"), quoted, asst("done"))).block).toBe(false);
  });

  it("does not treat a local command record as a prompt", () => {
    const ide = [user("<command-name>/ide</command-name>\n<command-message>ide</command-message>"), user("<local-command-stdout>Connected.</local-command-stdout>")];
    expect(decide(t(cmd("implement"), ...ide, asst("done"))).block).toBe(true);
    const failed = user("<local-command-stderr>Not connected.</local-command-stderr>");
    expect(decide(t(cmd("implement"), failed, asst("done"))).block).toBe(true);
  });
});

describe("rungs-stop-hook", () => {
  const run = (input) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stophook-"));
    const transcript = path.join(dir, "transcript.jsonl");
    fs.writeFileSync(transcript, t(cmd("make-pr"), asst("pushing")));
    const hook = fileURLToPath(new URL("../rungs-stop-hook.mjs", import.meta.url));
    try {
      const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, ...input }), encoding: "utf8" });
      expect({ status: r.status, stderr: r.stderr }).toEqual({ status: 0, stderr: "" });
      return r.stdout;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  it("hands background_tasks and last_assistant_message to the decision", () => {
    expect(run({})).toMatch(/"decision":"block"/);
    expect(run({ background_tasks: [{ type: "subagent" }] })).toBe("");
    expect(run({ last_assistant_message: "Rungs for Issue 84" })).toBe("");
  });
});
