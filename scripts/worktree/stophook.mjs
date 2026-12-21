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
// The transcript shapes below are not documented; observed in Claude Code 2.1.336 to 2.1.354.
const isNotification = (e) => e.type === "user" && e.origin?.kind === "task-notification";
// /ide, /clear and their output: a typed station command starts <command-message> and has an origin.
const isLocalCommand = (e) => !e.origin && /^<(command-name|local-command-stdout)>/.test(textOf(e));
// A prompt a person typed: not a tool result fed back to the model, and not a
// background task reporting back, which continues the turn that launched it.
const isPrompt = (e) =>
  e.type === "user" && !e.isMeta && !e.isCompactSummary && !isNotification(e) && !isLocalCommand(e) && !blocks(e).some((b) => b.type === "tool_result");

// The id of the tool call a report answers. One that lands mid-turn is queued as an attachment.
const reportedId = (e) => {
  const text = isNotification(e) ? textOf(e) : e.attachment?.commandMode === "task-notification" ? String(e.attachment.prompt) : "";
  return text.match(/<tool-use-id>([^<]+)<\/tool-use-id>/)?.[1];
};

// Where the current turn starts: the last typed prompt, or the earlier one whose
// turn launched a task that reports back after it.
function turnStart(all) {
  let start = Math.max(all.findLastIndex(isPrompt), 0);
  for (;;) {
    const ids = new Set(all.slice(start).map(reportedId).filter(Boolean));
    const launched = all.findIndex((e) => blocks(e).some((b) => b.type === "tool_use" && ids.has(b.id)));
    if (launched < 0 || launched >= start) return start;
    start = Math.max(all.slice(0, launched).findLastIndex(isPrompt), 0);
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
  const turn = all.slice(turnStart(all));

  const ran = new Set();
  for (const e of turn) {
    // Only the user's own command record: an assistant answer quoting the tag is not a station.
    for (const m of (e.type === "user" ? textOf(e) : "").matchAll(/<command-name>\/?([\w:-]+)<\/command-name>/g)) {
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
