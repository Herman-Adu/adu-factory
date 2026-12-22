// Stop-hook decision: a station turn must end with the rung block. Pure, no I/O.
// Wired in .claude/settings.json through scripts/rungs-stop-hook.mjs.

export const HEADER = "Rungs for Issue";
export const STATIONS = ["start-work", "implement", "make-pr", "resolve-review-suggestions", "finish-work"];

const entries = (transcript) =>
  transcript
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });

const blocks = (e) => (Array.isArray(e?.message?.content) ? e.message.content : typeof e?.message?.content === "string" ? [{ type: "text", text: e.message.content }] : []);
const textOf = (e) => blocks(e).filter((b) => b.type === "text").map((b) => b.text).join("\n");
// The transcript shapes below are not documented; observed in Claude Code 2.1.336 to 2.1.356.
const isNotification = (e) => e.type === "user" && e.origin?.kind === "task-notification";
// /ide, /clear and their output: a typed station command starts <command-message> and has an origin.
const isLocalCommand = (e) => !e.origin && /^<(command-name|local-command-std(out|err))>/.test(textOf(e));
// A prompt a person typed: not a tool result fed back to the model, and not a
// background task reporting back, which continues the turn that launched it.
const isPrompt = (e) =>
  e.type === "user" && !e.isMeta && !e.isCompactSummary && !isNotification(e) && !isLocalCommand(e) && !blocks(e).some((b) => b.type === "tool_result");

// The ids a report names. A monitor event has only the task id; other reports also
// name the tool call. One that lands mid-turn is queued as an attachment.
const reportedIds = (e) => {
  const text = isNotification(e) ? textOf(e) : e.attachment?.commandMode === "task-notification" ? String(e.attachment.prompt) : "";
  return [...text.matchAll(/<(?:tool-use-id|task-id)>([^<]+)</g)].map((m) => m[1]);
};

const launched = (e, ids) => ids.has(e.toolUseResult?.taskId) || blocks(e).some((b) => b.type === "tool_use" && ids.has(b.id));
const promptIndexBefore = (all, end) => Math.max(all.slice(0, end).findLastIndex(isPrompt), 0);
const lastPromptIndex = (all) => promptIndexBefore(all, all.length);
const printedBlock = (e) => e.type === "assistant" && textOf(e).includes(HEADER);

const isQueuedReport = (e) =>
  e.type === "queue-operation" && e.operation === "enqueue" && String(e.content).startsWith("<task-notification>");
// The text of the queue entry this transcript entry takes out, if any. One absorbed
// mid-turn has a "remove" that repeats the text, even when a subagent absorbed it and it
// never shows up here. One that gets its own turn has only a "dequeue" with no text, so
// the turn itself is the sign. The mid-turn attachment follows its "remove": not counted.
const takenFromQueue = (e) =>
  e.type === "queue-operation" && e.operation === "remove" ? e.content : isNotification(e) ? textOf(e) : undefined;

// A finished task leaves background_tasks before its report reaches the session. In
// between, the report is only a queue entry.
// A live Stop hook on 2.1.356 read the entry from the file with background_tasks empty.
// Entries before the last typed prompt are skipped: a session that ends with a report
// queued never delivers it, and after a resume it would keep the check off. The cost:
// a prompt that overtakes a queued report can still be blocked once, too early.
function reportPending(all) {
  const pending = [];
  for (const e of all.slice(lastPromptIndex(all))) {
    if (isQueuedReport(e)) pending.push(e.content);
    const taken = pending.indexOf(takenFromQueue(e));
    if (taken >= 0) pending.splice(taken, 1);
  }
  return pending.length > 0;
}

// Where the current turn starts: the last typed prompt, or the earlier one whose
// turn launched a task that reports back after it. A station that printed its
// block before that prompt is finished, and a late report does not reopen it.
function turnStart(all) {
  let start = lastPromptIndex(all);
  for (;;) {
    const ids = new Set(all.slice(start).flatMap(reportedIds));
    const at = all.findIndex((e) => launched(e, ids));
    if (at < 0 || at >= start) return start;
    const earlier = promptIndexBefore(all, at);
    if (all.slice(earlier, start).some(printedBlock)) return start;
    start = earlier;
  }
}

// Background work that wakes the session again, so the station is waiting, not done.
// Left out on purpose, since no station starts them: teammate (long-lived, it would
// switch the check off), cloud session, MCP task, and session_crons wakeups.
// Trade-off: the hook cannot tell a shell or monitor the station waits on from a
// dev server or log watch left running, so a leftover one skips the check.
const WAITING = ["subagent", "workflow", "shell", "monitor"];

const stationOf = (s) => STATIONS.find((n) => s === n || s.endsWith(`:${n}`));

/**
 * @param {string} transcript JSONL transcript text.
 * @param {{ stopHookActive?: boolean, backgroundTasks?: { type: string }[], lastAssistantMessage?: string }} [opts]
 * @returns {{ block: boolean, reason?: string }}
 */
export function decide(transcript, { stopHookActive = false, backgroundTasks = [], lastAssistantMessage } = {}) {
  if (stopHookActive) return { block: false }; // already re-prompted once: never loop
  if (backgroundTasks.some((task) => WAITING.includes(task.type))) return { block: false };
  const all = entries(transcript);
  if (reportPending(all)) return { block: false };
  const turn = all.slice(turnStart(all));

  const ran = new Set();
  for (const e of turn) {
    // Only the user's own command record: an answer or a task report quoting the tag is not a station.
    for (const m of (isPrompt(e) ? textOf(e) : "").matchAll(/<command-name>\/?([\w:-]+)<\/command-name>/g)) {
      const st = stationOf(m[1]);
      if (st) ran.add(st);
    }
    for (const b of blocks(e)) {
      if (b.type === "tool_use" && b.name === "Skill") {
        const st = stationOf(String(b.input?.skill ?? ""));
        if (st) ran.add(st);
      }
    }
  }
  if (ran.size === 0) return { block: false };

  // The transcript may not hold the final message yet; older versions send no field.
  const finalText = lastAssistantMessage ?? textOf(turn.findLast((e) => e.type === "assistant" && textOf(e).trim()));
  if (finalText.includes(HEADER)) return { block: false };
  return {
    block: true,
    reason: `A station skill ran this turn (${[...ran].join(", ")}) but the final message has no "${HEADER}" block. Run \`node scripts/worktree.mjs rungs <issue>\` and paste its stdout verbatim as the last thing in your final message.`,
  };
}
