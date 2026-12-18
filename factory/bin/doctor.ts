// bin/doctor [target-repo]: a read-only check of an installed repo. Writes nothing.
// Exits 1 when any check fails; a warn does not change the exit code.
import path from "node:path";

import { exitCodeOf, formatFindings, reason, worst, type Finding } from "../src/doctor.ts";
import { diagnose } from "../src/doctor-run.ts";

const target = path.resolve(process.argv[2] ?? process.cwd());
let findings: Finding[];
try {
  findings = diagnose(target);
} catch (e) {
  console.error(`doctor: ${reason(e)}`);
  process.exit(1);
}
console.log(formatFindings(findings));
const verdict = worst(findings);
const SUMMARY = { ok: "all checks passed", warn: "passed with warnings", fail: "failed, fix the lines marked FAIL" } as const;
console.log(`doctor: ${SUMMARY[verdict]}`);
process.exit(exitCodeOf(findings));
