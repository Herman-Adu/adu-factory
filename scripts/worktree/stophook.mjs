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
// A real prompt, not a tool result fed back to the model.
const isPrompt = (e) => e.type === "user" && !blocks(e).some((b) => b.type === "tool_result") && !e.isMeta;

export const REVIEW_RUN = "Running Copilot Code Review";
// A run that fails at startup is named `dynamic`, so a watch may pick it by path instead.
export const REVIEW_PATH = "dynamic/agents/copilot-pull-request-reviewer";
// A Monitor call whose command names the review workflow, by name or by path.
const watchesReview = (turn) =>
  turn.some((e) => blocks(e).some((b) => b.type === "tool_use" && b.name === "Monitor" && [REVIEW_RUN, REVIEW_PATH].some((id) => JSON.stringify(b.input ?? {}).includes(id))));

// A Bash or PowerShell call that pushes. make-pr aborts before this (on main, a rejected push), so no PR exists to watch.
const pushed = (turn) =>
  turn.some((e) => blocks(e).some((b) => b.type === "tool_use" && (b.name === "Bash" || b.name === "PowerShell") && /\bgit\b[^\n]*\bpush\b/.test(String(b.input?.command ?? ""))));

const stationOf = (s) => STATIONS.find((n) => s === n || s.endsWith(`:${n}`));

/**
 * @param {string} transcript JSONL transcript text.
 * @param {{ stopHookActive?: boolean }} [opts]
 * @returns {{ block: boolean, reason?: string }}
 */
export function decide(transcript, { stopHookActive = false } = {}) {
  if (stopHookActive) return { block: false }; // already re-prompted once: never loop
  const all = entries(transcript);
  const start = all.findLastIndex(isPrompt);
  const turn = all.slice(Math.max(start, 0));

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

  // make-pr opens the PR and must leave the Copilot review being watched (SKILL.md step 5).
  // A turn that aborted before pushing has no review to watch; it still owes the rung block below.
  if (ran.has("make-pr") && pushed(turn) && !watchesReview(turn)) {
    return {
      block: true,
      reason: `make-pr ran this turn but no review watch was started. Start the Monitor tool on the "${REVIEW_RUN}" run (pick it by its path, "${REVIEW_PATH}", as the name can miss a run that failed at startup) for the pushed head SHA (SKILL.md step 5), then write the report.`,
    };
  }

  const last = [...turn].reverse().find((e) => e.type === "assistant" && textOf(e).trim());
  if (last && textOf(last).includes(HEADER)) return { block: false };
  return {
    block: true,
    reason: `A station skill ran this turn (${[...ran].join(", ")}) but the final message has no "${HEADER}" block. Run \`node scripts/worktree.mjs rungs <issue>\` and paste its stdout verbatim as the last thing in your final message.`,
  };
}
