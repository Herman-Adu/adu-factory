// What bin/install says about an install it has decided and not yet done. Text only: nothing here reads or writes a file.
import path from "node:path";

import { ADDENDA_RECORD } from "./addenda.ts";
import type { ChainPlan } from "./chain.ts";
import { jobNamesOnPullRequests, reportedBy } from "./doctor.ts";
import type { OwnedFile, OwnedPlan } from "./install-plan.ts";

const list = (title: string, items: string[]): string[] => (items.length === 0 ? [] : [`\n${title} (${items.length}):`, ...items.map((i) => `  ${i}`)]);

/** Named on every install: nothing there changes them, and each may contradict what is installed. */
export const leftoversReport = (leftovers: string[], takenScripts: string[]): string => [
  ...list("left behind by earlier stations or engine code; the install does not touch them, so delete each one nothing else uses", leftovers),
  ...list("package.json scripts whose name the chain needs; move what they do to another name", takenScripts),
].join("\n");

export interface DryRun {
  target: string;
  owned: OwnedPlan;
  chain: ChainPlan;
  /** The files written only where absent, as they would be written. */
  proposed: Record<string, string>;
  /** The project's own settings files that are there, so kept. */
  kept: string[];
  /** Files that go for another reason than the plans'. */
  removed: string[];
  hasLock: boolean;
  /** What becomes of the record of the project's addenda; null when it stays as it is. */
  record: "added" | "changed" | null;
  leftovers: string[];
  takenScripts: string[];
}

export function dryRunReport({ target, owned, chain, proposed, kept, removed, hasLock, record, leftovers, takenScripts }: DryRun): string {
  const { starters: projectDocs } = chain;
  const settings = ".claude/settings.json";
  const lock = "factory.lock.json";
  return [
    `install: dry run for ${target}, nothing is written`,
    ...list("added", [...owned.added, ...projectDocs.written, ...Object.keys(proposed), ...(chain.settings === "written" ? [settings] : []), ...(hasLock ? [] : [lock]), ...(record === "added" ? [ADDENDA_RECORD] : [])]),
    ...list("replaced: differs from the template, and is an older version of it or of the upstream skill", [...owned.replaced, ...projectDocs.updated]),
    ...list("replaced or removed because you accepted it", owned.accepted),
    ...list("changed", [...(chain.settings === "merged" ? [`${settings} (the Stop hook and the factory's allow rules are merged in)`] : []), ...(hasLock ? [lock] : []), ...(record === "changed" ? [ADDENDA_RECORD] : [])]),
    ...list("removed", [...chain.removed, ...owned.removed, ...removed]),
    ...list("kept, the project's own", [
      ...kept, ...projectDocs.kept,
      ...projectDocs.stale.map((s) => `${s.to} (may be stale: compare it with the template's ${s.from})`),
      ...projectDocs.deleted.map((rel) => `${rel} (deleted by the project, and left so)`),
    ]),
    `\nalready the template's text: ${owned.unchanged.length + projectDocs.current.length} file(s)`,
    ...chain.warnings.map((w) => `warning: ${w}`),
    leftoversReport(leftovers, takenScripts),
  ].join("\n");
}

/** Why the files among `stopped` stop the install, how to see each edit, and the way through. */
export function stoppedProblems(owned: OwnedPlan, files: OwnedFile[], target: string, template: string): string[] {
  if (owned.stopped.length === 0) return [];
  const from = new Map(files.map((f) => [f.to, f.from]));
  const lines = owned.stopped.map((rel) => {
    const source = from.get(rel);
    return `  ${rel}\n    ${source === undefined ? "the template no longer has it, so it would be removed" : `git diff --no-index "${path.join(target, rel)}" "${path.join(template, source)}"`}`;
  });
  const out = [`these files are the template's to write, but hold a text it never shipped, so replacing them would lose an edit:\n${lines.join("\n")}\n`
    + "An edit worth keeping goes into the template, or becomes a skill of its own under another name. Then accept each one by name: --accept <file>, or --accept .claude/skills/<skill> for a whole skill."];
  if (owned.unchecked.length > 0) out.push(`the history of the vendored skills could not be read from GitHub, so some of those may only be an older version, not an edit: ${owned.unchecked.join(", ")}. Re-run when it can be reached`);
  return out;
}

/**
 * The checks `finish` would wait for in vain, or none.
 * @param workflows the repo's own, path to text
 * @param conventions the workflow install writes where absent
 */
export function ciProblems(workflows: Record<string, string>, conventions: { path: string; text: string }, required: string[]): string[] {
  const reported = jobNamesOnPullRequests(Object.values({ [conventions.path]: conventions.text, ...workflows }));
  // With no CI of its own yet there is only that one's job to compare: the doctor says that the rest is missing.
  const hasCi = Object.keys(workflows).some((f) => f !== conventions.path);
  const expected = hasCi ? required : required.filter((c) => reportedBy(jobNamesOnPullRequests([conventions.text]), c));
  const missing = expected.filter((c) => !reportedBy(reported, c));
  return missing.length === 0 ? [] : [`\`finish\` would wait for checks no workflow here reports on a pull request: ${missing.join(", ")}. The jobs that do report: ${reported.join(", ") || "none"}. Rename the job, or name yours in \`requiredChecks\` in worktree.config.json (with none yet, save the one the dry run proposes and edit it). If something else reports it: --accept-check <name>`];
}
