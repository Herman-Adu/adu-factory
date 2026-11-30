// Checks a PR title and branch name against the house conventions. Runs in CI.
//
//   PR_TITLE="..." HEAD_REF="..." node factory/bin/check-conventions.ts
import { checkConventions } from "../src/conventions.ts";

const title = process.env["PR_TITLE"] ?? "";
const branch = process.env["HEAD_REF"] ?? "";
const failures = checkConventions(title, branch);

if (failures.length > 0) {
  console.error(failures.join("\n\n"));
  process.exitCode = 1;
} else {
  console.log(`conventions ok: "${title}" on ${branch}`);
}
