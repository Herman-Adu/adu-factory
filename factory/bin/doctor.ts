// bin/doctor [target-repo]: a read-only check of an installed repo. Writes nothing.
// Exits 1 when any check fails; a warn does not change the exit code.
import path from "node:path";

import { formatFindings, worst } from "../src/doctor.ts";
import { diagnose } from "../src/doctor-run.ts";

const target = path.resolve(process.argv[2] ?? process.cwd());
let findings;
try {
  findings = await diagnose(target);
} catch (e) {
  console.error(`doctor: ${(e as Error).message.split("\n")[0]}`);
  process.exit(1);
}
console.log(formatFindings(findings));
const verdict = worst(findings);
console.log(`doctor: ${verdict === "ok" ? "all checks passed" : verdict === "warn" ? "passed with warnings" : "failed, fix the lines marked FAIL"}`);
process.exit(verdict === "fail" ? 1 : 0);
