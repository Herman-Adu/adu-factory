// Claude Code Stop hook: blocks a station turn that ends without the rung block.
// Reads the hook JSON on stdin; prints {"decision":"block","reason":...} to refuse.
import fs from "node:fs";

import { decide } from "./worktree/stophook.mjs";

let input = {};
try {
  input = JSON.parse(fs.readFileSync(0, "utf8"));
} catch {
  process.exit(0); // unreadable input: never trap the session
}
let transcript = "";
try {
  transcript = fs.readFileSync(input.transcript_path, "utf8");
} catch {
  process.exit(0);
}
const v = decide(transcript, {
  stopHookActive: Boolean(input.stop_hook_active),
  backgroundTasks: input.background_tasks,
  lastAssistantMessage: input.last_assistant_message,
});
if (v.block) console.log(JSON.stringify({ decision: "block", reason: v.reason }));
