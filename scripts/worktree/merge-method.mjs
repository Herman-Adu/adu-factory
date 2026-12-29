// How one pull request is merged, when the repo has a command that says so (`mergeMethodCommand`). A repo that takes a
// template's updates by git merge needs those PRs to land as merge commits: a squash loses the merged-in version, which the
// next update starts from.

import { runCommand } from "./proc.mjs";

const ANSWERS = ["merge", "squash"];
export const isMergeAnswer = (text) => ANSWERS.includes(text);
const LIMIT = 2 * 60_000;

/**
 * The command's answer for a PR: `merge` or `squash`, on stdout and alone there. Throws an Error that says what went wrong
 * for anything else, and never falls back: a squash that should have been a merge cannot be put right afterwards.
 * @param {string[]} command
 * @param {{ head: string, base: string, cwd: string }} of the shas, given to the command as its last two arguments
 */
export async function askMergeMethod(command, { head, base, cwd }) {
  const asked = [...command, head, base];
  const res = await runCommand(asked, { cwd, limit: LIMIT, output: "capture" });
  const answer = res.stdout.trim();
  const printed = answer === "" ? "it printed nothing" : `it printed: ${answer.slice(0, 2000)}`;
  if (!res.ok) throw new Error(`mergeMethodCommand: ${res.problem}; ${printed}`);
  if (isMergeAnswer(answer)) return answer;
  throw new Error(`mergeMethodCommand: \`${asked.join(" ")}\` must print ${ANSWERS.join(" or ")} and nothing else; ${printed}`);
}
