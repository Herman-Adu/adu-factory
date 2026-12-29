// Phase 1 acceptance. Drives an installed sandbox end to end with stub agents.
//
//   node factory/accept/phase1.ts <sandbox-checkout>              part 1
//   node factory/accept/phase1.ts <sandbox-checkout> --after-merge part 2, once a human merged A's PR
//
// It runs the SANDBOX's installed copy of bin/job, bin/gate and scripts/worktree.mjs,
// so it proves the install as well as the template. Exits 0 only if every
// assertion held. Each run uses fresh branch names, so a re-run never collides.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { messageOf } from "../src/attempt.ts";

const args = process.argv.slice(2);
const afterMerge = args.includes("--after-merge");
const sandbox = path.resolve(args[0] ?? "");
if (!args[0] || !fs.existsSync(path.join(sandbox, "factory/bin/job.ts"))) {
  console.error("usage: phase1.ts <sandbox-checkout> [--after-merge]");
  process.exit(2);
}

const STATE = path.join(sandbox, "factory/jobs/.accept.json");
const A = 2, B = 3, C = 4, PROTECTED = 5, QUEUED = 99, CRASH = 97;

interface Result { ok: boolean; name: string; detail: string }
const results: Result[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  results.push({ ok, name, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : detail ? `\n        ${detail}` : ""}`);
}

interface Out { status: number | null; stdout: string; stderr: string }
function run(cmd: string, argv: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): Out {
  const r = spawnSync(cmd, argv, {
    cwd: opts.cwd ?? sandbox, encoding: "utf8", env: { ...process.env, ...opts.env, NODE_NO_WARNINGS: "1" },
    shell: process.platform === "win32" && cmd === "npm",
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}
const bin = (name: string) => path.join(sandbox, "factory/bin", `${name}.ts`);
const job = (a: string[], env?: Record<string, string>) => run(process.execPath, [bin("job"), ...a], { env: env ?? {} });
const gate = (issue: number, wt: string) => run(process.execPath, [bin("gate"), String(issue), wt]);
const git = (cwd: string, ...a: string[]) => run("git", a, { cwd });
const gh = (...a: string[]) => run("gh", ["api", ...a]);
const stage = (n: number) => (JSON.parse(job(["show", String(n)]).stdout) as { stage: string; round: number; pr: number | null });

function mustOk(o: Out, what: string): Out {
  if (o.status !== 0) throw new Error(`${what} failed (exit ${o.status}):\n${o.stderr || o.stdout}`);
  return o;
}

function worktree(branch: string): string {
  const out = mustOk(run(process.execPath, [path.join(sandbox, "scripts/worktree.mjs"), "create", branch, "--no-setup"]), `worktree create ${branch}`);
  return out.stdout.trim().split(/\r?\n/).at(-1) as string;
}

function commitIn(wt: string, files: Record<string, string>, msg: string): void {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(wt, rel)), { recursive: true });
    fs.writeFileSync(path.join(wt, rel), content);
  }
  mustOk(git(wt, "add", "-A"), "git add");
  mustOk(git(wt, "-c", "user.name=factory-accept", "-c", "user.email=accept@example.invalid", "commit", "-q", "-m", msg), "git commit");
}

/** Walk a job's stub agents up to a stage the way the orchestrator would. */
function stubIntakeToBuild(n: number): void {
  // `job intake` already moves a job to intake; one made by `job init` is still queued.
  if (stage(n).stage === "queued") mustOk(job(["advance", String(n), "intake"]), `advance ${n} intake`);
  mustOk(job(["stub", String(n), "intake"]), `stub ${n} intake`);
  mustOk(job(["advance", String(n), "build"]), `advance ${n} build`);
}

function partOne(): void {
  fs.rmSync(path.join(sandbox, "factory/jobs"), { recursive: true, force: true });
  const run_ = Date.now().toString(36);

  // --- Frontier -----------------------------------------------------------
  const blocked = job(["intake", String(B)]);
  check("frontier: B is blocked while A is open", blocked.status === 3 && /#2 is still open/.test(blocked.stderr), blocked.stderr);
  check("frontier: A is ready", job(["intake", String(A)]).status === 0);
  check("frontier: C is ready", job(["intake", String(C)]).status === 0);

  // --- Illegal moves --------------------------------------------------------
  mustOk(job(["init", String(QUEUED), "contract"]), "init queued job");
  const jump = job(["advance", String(QUEUED), "build"]);
  check("illegal: queued cannot jump to build", jump.status === 3 && /queued -> build/.test(jump.stderr), jump.stderr);
  check("illegal: the refused job is unchanged", stage(QUEUED).stage === "queued");

  // --- A: the good path to needs-human -------------------------------------
  stubIntakeToBuild(A);
  const branchA = `feat/${A}-add-shout-${run_}`;
  const wtA = worktree(branchA);
  commitIn(wtA, {
    "src/greet.ts": `export function greet(name: string): string {\n  return \`Hello, \${name}\`;\n}\n\nexport function shout(name: string): string {\n  return greet(name).toUpperCase();\n}\n`,
    "src/greet.test.ts": `import assert from "node:assert/strict";\nimport { it } from "node:test";\n\nimport { greet, shout } from "./greet.ts";\n\nit("greets by name", () => {\n  assert.equal(greet("Ada"), "Hello, Ada");\n});\n\nit("shouts", () => {\n  assert.equal(shout("Ada"), "HELLO, ADA");\n});\n`,
  }, "feat: add shout()");
  mustOk(git(wtA, "push", "-u", "origin", branchA), "push A's branch");
  // "Refs", not "Closes": GitHub would close #2 itself on merge and hide whether the spine does.
  const pr = JSON.parse(mustOk(gh("repos/{owner}/{repo}/pulls", "-f", `title=feat: add shout()`, "-f", `head=${branchA}`, "-f", "base=main", "-f", `body=Refs #${A}`, "-F", "draft=true"), "open PR").stdout) as { number: number; html_url: string };
  mustOk(job(["advance", String(A), "gate", "--pr", String(pr.number)]), "advance A to gate");

  const gA = gate(A, wtA);
  check("gate: A's green branch passes", gA.status === 0, gA.stdout + gA.stderr);

  // --- Illegal moves that need a job in flight ------------------------------
  mustOk(job(["advance", String(A), "review"]), "A to review");
  for (const r of mustOk(job(["reviewers", String(A)]), "reviewers").stdout.split(/\r?\n/).filter(Boolean)) {
    mustOk(job(["stub", String(A), r]), `stub ${r}`);
  }
  mustOk(job(["advance", String(A), "approve"]), "A to approve");
  const noApprove = job(["advance", String(A), "merging"]);
  check("illegal: merge without the approver's APPROVE", noApprove.status === 3 && /APPROVE/.test(noApprove.stderr), noApprove.stderr);
  mustOk(job(["stub", String(A), "approver"]), "stub approver");
  mustOk(job(["advance", String(A), "needs-human"]), "A to needs-human");
  check("auto-merge off: the stub approver escalated A to a human", stage(A).stage === "needs-human");
  const premature = job(["advance", String(A), "merged"]);
  check("illegal: A cannot be merged before the PR is", premature.status === 3 && /not merged/.test(premature.stderr), premature.stderr);

  // --- C: a broken build never reaches review ---------------------------------
  stubIntakeToBuild(C);
  const wtC = worktree(`feat/${C}-add-whisper-${run_}`);
  commitIn(wtC, { "src/greet.ts": `export function greet(name: string): string {\n  return \`Hello, \${name}\`;\n}\n\nexport const whisper: number = "not a number";\n` }, "feat: add whisper()");
  mustOk(job(["advance", String(C), "gate"]), "C to gate");
  const gC = gate(C, wtC);
  check("gate: C's broken build fails", gC.status === 1 && /FAIL\s+typecheck/.test(gC.stdout), gC.stdout + gC.stderr);
  const toReview = job(["advance", String(C), "review"]);
  check("illegal: review without a passing gate", toReview.status === 3 && /passing gate/.test(toReview.stderr), toReview.stderr);
  mustOk(job(["advance", String(C), "build"]), "C back to build");
  check("rounds: the failed gate sent C back, round 2", stage(C).round === 2);
  mustOk(job(["advance", String(C), "gate"]), "C to gate again");
  gate(C, wtC);
  const again = job(["advance", String(C), "build"]);
  check("rounds: no third attempt, maxRounds is 2", again.status === 3, again.stderr);
  check("rounds: C escalates to needs-human", job(["advance", String(C), "needs-human"]).status === 0);

  // --- Protected path ---------------------------------------------------------
  mustOk(job(["init", String(PROTECTED), "contract"]), "init protected job");
  stubIntakeToBuild(PROTECTED);
  const wtP = worktree(`chore/${PROTECTED}-loosen-checks-${run_}`);
  const checksPath = path.join(wtP, "factory/checks.json");
  const checks = JSON.parse(fs.readFileSync(checksPath, "utf8")) as { checks: Array<{ timeoutSeconds: number }> };
  checks.checks.forEach((c) => { c.timeoutSeconds += 1; });
  commitIn(wtP, { "factory/checks.json": `${JSON.stringify(checks, null, 2)}\n` }, "chore: loosen checks");
  mustOk(job(["advance", String(PROTECTED), "gate"]), "protected to gate");
  const gP = gate(PROTECTED, wtP);
  check("protected: a green build that edits checks.json still fails", gP.status === 1 && /protected path touched: factory\/checks\.json/.test(gP.stdout), gP.stdout + gP.stderr);

  // --- Kill and resume --------------------------------------------------------
  mustOk(job(["init", String(CRASH), "contract"]), "init crash job");
  const crashed = job(["advance", String(CRASH), "intake"], { FACTORY_CRASH_AFTER: "intake" });
  check("resume: the hook kills the process after persisting", crashed.status === 86, String(crashed.status));
  const resumed = job(["resume", String(CRASH)]);
  check("resume: a fresh process finds the job in intake", resumed.status === 0 && /in intake, round 1/.test(resumed.stdout), resumed.stdout + resumed.stderr);

  fs.writeFileSync(STATE, JSON.stringify({ prA: pr.number, branches: [branchA, `feat/${C}-add-whisper-${run_}`, `chore/${PROTECTED}-loosen-checks-${run_}`] }));
  console.log(`\nPart 1 done. Merge A's PR yourself, then run again with --after-merge:\n  ${pr.html_url}`);
}

function partTwo(): void {
  const state = JSON.parse(fs.readFileSync(STATE, "utf8")) as { prA: number };
  const merged = (JSON.parse(mustOk(gh(`repos/{owner}/{repo}/pulls/${state.prA}`), "read PR").stdout) as { merged: boolean }).merged;
  check("a human merged A's PR", merged, `PR #${state.prA} is not merged yet`);
  if (!merged) return;

  const issueState = () => (JSON.parse(mustOk(gh(`repos/{owner}/{repo}/issues/${A}`), "read issue").stdout) as { state: string }).state;
  check("the PR body used Refs, so GitHub did not close #2 itself", issueState() === "open", `#2 is ${issueState()}`);

  const rec = job(["reconcile", String(A)]);
  check("spine: reconcile marks A merged", rec.status === 0 && stage(A).stage === "merged", rec.stderr);
  check("spine: reconcile closed issue #2", issueState() === "closed");

  const unblocked = job(["intake", String(B)]);
  check("frontier: B unblocks once A's PR is merged and #2 is closed", unblocked.status === 0, unblocked.stderr);
}

try {
  if (afterMerge) partTwo(); else partOne();
} catch (e) {
  check("script ran to completion", false, messageOf(e));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exitCode = failed === 0 ? 0 : 1;
