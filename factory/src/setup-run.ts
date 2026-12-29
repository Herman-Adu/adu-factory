// What makes an installed repo work besides its files: the project's addenda pinned, factory/jobs/ ignored, the labels on GitHub.
// bin/install ends with it, and bin/setup is it alone, for a repo that got the files through its own template. It copies nothing.
import { execFileSync } from "node:child_process";

import { ADDENDA_DIR, ADDENDA_RECORD, pinAddenda, type Pin } from "./addenda.ts";
import { exitCodeOf, formatFindings, reason, wantedLabels } from "./doctor.ts";
import { diagnose, ghGet, realProbe } from "./doctor-run.ts";
import { setupTarget } from "./setup.ts";
import { loadConfig } from "./store.ts";

/** Says each addendum whose pin changed, so an edit nobody meant is not accepted in silence. */
export function sayDrift(by: string, { drift }: Pin): void {
  for (const d of drift) console.log(`${by}: re-pinned ${ADDENDA_DIR}: ${d}`);
}

/**
 * Sets up the repo at `target` and says what it did, as `by`. Safe to repeat. Throws before it writes anything when the addenda
 * cannot be pinned. Labels that could not be created are a warning.
 * @returns whether the labels are there
 */
export function runSetup(target: string, by: string): boolean {
  const labels = wantedLabels(loadConfig(target));
  const { repo } = realProbe(target);
  const pin = pinAddenda(target);
  sayDrift(by, pin);
  console.log(pin.files.length > 0
    ? `${by}: kept ${ADDENDA_DIR} (the project's own, ${pin.files.length} file(s), hashed in ${ADDENDA_RECORD})`
    : `${by}: no ${ADDENDA_DIR}: to name changes this project never wants merged without a person, see factory/agents/README.md, "Project addenda"`);
  const setup = setupTarget(target, labels, repo === null ? null : {
    labels: () => (ghGet(target, `repos/${repo}/labels?per_page=100`) as Array<Record<string, unknown>>).map((l) => String(l["name"])),
    create: (name) => { execFileSync("gh", ["api", "-X", "POST", `repos/${repo}/labels`, "-f", `name=${name}`], { cwd: target, stdio: ["ignore", "pipe", "pipe"] }); },
  });
  console.log(setup.gitignoreAdded.length > 0 ? `${by}: added ${setup.gitignoreAdded.join(", ")} to .gitignore` : `${by}: .gitignore already lists factory/jobs/`);
  if (setup.labelsCreated === null) console.warn(`${by}: warning: labels were not set up (${setup.labelsError}); the doctor below says what is missing`);
  else console.log(setup.labelsCreated.length > 0 ? `${by}: created the label(s) ${setup.labelsCreated.join(", ")}` : `${by}: the labels ${labels.join(", ")} already exist`);
  return setup.labelsCreated !== null;
}

/** Runs the doctor and prints what it found. Returns the exit code; a doctor that cannot run is 1. */
export function sayDoctor(target: string, by: string): number {
  console.log(`\n${by}: doctor`);
  try {
    const findings = diagnose(target);
    console.log(formatFindings(findings));
    return exitCodeOf(findings);
  } catch (e) {
    console.error(`${by}: the doctor could not run: ${reason(e)}`);
    return 1;
  }
}
