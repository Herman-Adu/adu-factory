// bin/job: the only door to job.json.
//
//   node factory/bin/job.ts init <issue> <surface>[,<surface>...]   job in `queued`, no GitHub needed
//   node factory/bin/job.ts intake <issue>               checks the ticket + frontier, creates the job
//   node factory/bin/job.ts create <issue>              job in `queued` for an open, labelled issue; refuses when no slot is free
//   node factory/bin/job.ts queue                        one line per issue: action issue job stage note (read-only)
//   node factory/bin/job.ts show <issue>
//   node factory/bin/job.ts report <issue>              one line, from job.json: the latest step, its verdict, the stage (read-only)
//   node factory/bin/job.ts list
//   node factory/bin/job.ts verdict <issue> <agent> <VERDICT> [--risk low|medium|high]
//   node factory/bin/job.ts intake-record <issue> <run.json>   the intake agent's `claude -p` result: the spine decides
//   node factory/bin/job.ts intake-post <issue>     post again the comment for the recorded verdict (no agent, no stage change)
//   node factory/bin/job.ts intake-run <issue>      launch the intake agent, record its verdict, move the job, comment
//   node factory/bin/job.ts build-run <issue>       make the worktree, launch the builder, record its verdict and cost, move the job
//   node factory/bin/job.ts review-run <issue>      run every routed reviewer in parallel, record each verdict and cost, move the job
//   node factory/bin/job.ts approve-run <issue>     run the approver, record its verdict and cost, write decision.md; ESCALATE -> needs-human
//   node factory/bin/job.ts merge <issue>           the only merge: APPROVE + autoMerge with a check marked as the tests, sync, pre-merge gate, push, ready, merge via the API
//   node factory/bin/job.ts stub <issue> <agent>         canned verdict (Phase 1)
//   node factory/bin/job.ts advance <issue> <stage> [--by who] [--pr n] [--worktree path]   (--worktree: required for build -> gate)
//   node factory/bin/job.ts reviewers <issue>            the routed reviewers
//   node factory/bin/job.ts resume <issue>               what to do next, from files
//   node factory/bin/job.ts reopen <issue> --reason "<text>" --by <name>   human only: rejected -> intake
//   node factory/bin/job.ts feedback <issue> [--by who]   needs-human -> build; the text is on stdin
//   node factory/bin/job.ts reject <issue> [--by who]      needs-info|needs-human -> rejected; the reason is on stdin, posted on the issue, the PR closed, the queue and waiting labels removed; the issue stays open
//   node factory/bin/job.ts answer <issue> [--by who]      needs-info: the answer is on stdin, posted on the issue; the queue then resumes the job
//   node factory/bin/job.ts new-issue --surface <name>[,<name>...]   a new feature: stdin is the title line, then the body; opens the issue labelled for the queue, prints its number
//   node factory/bin/job.ts summary [<issue>...]           one table: job, issue, stage, round, PR, cost, time, and a total
//   node factory/bin/job.ts reconcile <issue>            human merged the PR: record merged, close the issue, remove the queue label, the worktree and branches (a dirty worktree and its branch are kept)
//
// Exit codes: 0 ok, 1 error, 2 usage, 3 refused (illegal move / blocked ticket).
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

import { BUILD_FILE, parseBuildMd } from "../src/build.ts";
import { observeBranch, publishBranch } from "../src/build-observe.ts";
import { sandboxApp } from "../src/app-box.ts";
import { openBuildBox } from "../src/build-box.ts";
import type { WorktreeInfo } from "../src/build-launch.ts";
import { runBuild } from "../src/build-run.ts";
import { APPROVE_TIMEOUT_MS } from "../src/approve-launch.ts";
import { runApprover } from "../src/approve-run.ts";
import { loadJobConfig, readChecks } from "../src/auto-merge.ts";
import { openCheckBox } from "../src/check-box.ts";
import { changedFiles, runGate } from "../src/gate.ts";
import { jobSandbox } from "../src/job-sandbox.ts";
import { realSbx, removeSandboxes } from "../src/sandbox.ts";
import { cleanupJob } from "../src/cleanup.ts";
import { gitCleanupDeps } from "../src/cleanup-observe.ts";
import { createWorktree, mergeMethodOf, nameBranch } from "../src/engine.ts";
import { mergeLine, reconcileJob, runMerge } from "../src/merge.ts";
import { checksWait, sleepSync } from "../src/merge-checks.ts";
import { pushBranch, syncBranch } from "../src/merge-observe.ts";
import { outputOf } from "../src/intake-launch.ts";
import { REVIEW_TIMEOUT_MS } from "../src/review-launch.ts";
import { branchDiff } from "../src/review-observe.ts";
import { runReviews } from "../src/review-run.ts";
import { classifyBlockers, isUnblocked } from "../src/frontier.ts";
import * as gh from "../src/github.ts";
import { checkIntake } from "../src/intake.ts";
import { postIntakeComment } from "../src/intake-comment.ts";
import { postRecordedIntake, runIntake } from "../src/intake-run.ts";
import { recordIntake } from "../src/intake-result.ts";
import { answerJob, feedback, newIssue, rejectJob } from "../src/human.ts";
import { costOf, createRefusals, formatRow, hasReply, planQueue, slotRefusal, summaryTable } from "../src/queue.ts";
import { reportLine } from "../src/report.ts";
import { reviewersOf } from "../src/route.ts";
import { Risk, Stage, Verdict, type Checks } from "../src/schemas.ts";
import { loadAgents } from "../src/agents.ts";
import { IllegalMove, recordVerdict, reopen, transition, type Facts } from "../src/stages.ts";
import { JobExists, createJob, jobDir, jobExists, jobId, listJobs, loadChecks, loadWorktreeConfig, mainRoot, newJob, nextAction, readJob, writeJob } from "../src/store.ts";
import { stubVerdict } from "../src/stubs.ts";
import { labelledSurfaces, parseSurfaces } from "../src/surfaces.ts";

class Usage extends Error {}

/** The finished job's sandboxes, worktree and branches, removed; the problems for a person to finish. */
const cleanupIssue = (root: string, issue: number): string[] => [...removeSandboxes(realSbx(), root, issue), ...cleanupJob(issue, gitCleanupDeps(root))];

/** The branch and path for an issue, made by the chain's worktree engine, never by hand. */
function makeWorktree(root: string, issue: number): WorktreeInfo {
  const branch = nameBranch(root, issue);
  return { path: createWorktree(root, branch), branch, base: loadWorktreeConfig(root).base };
}

/** The roles this repo has an agent for, from factory/agents. */
const agentRoles = (root: string) => new Set(loadAgents(path.join(root, "factory/agents")).map((a) => a.role));

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

function issueArg(s: string | undefined): number {
  if (!/^[0-9]+$/.test(s ?? "")) throw new Usage("an issue number is required");
  return Number(s);
}

/** Who is at the keyboard, for the note a human leaves. */
const operator = (): string => os.userInfo().username;

async function main(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  const root = mainRoot();
  const config = loadJobConfig(root);
  const now = new Date();

  switch (cmd) {
    case "init": {
      const n = issueArg(args[0]);
      let surfaces: string[];
      try { surfaces = parseSurfaces(args.slice(1).join(","), config); } catch (e) { throw new Usage((e as Error).message); }
      const job = newJob(n, surfaces, now, "init");
      createJob(root, job);
      console.log(`${jobId(n)} created in queued`);
      return 0;
    }

    case "create": {
      const n = issueArg(args[0]);
      if (jobExists(root, jobId(n))) throw JobExists.of(root, jobId(n), n);
      const issue = gh.getIssue(gh.repoOf(root), n, root);
      const problems = createRefusals(issue, config, listJobs(root), agentRoles(root));
      if (problems.length > 0) {
        console.error(`#${n} cannot be queued:\n- ${problems.join("\n- ")}`);
        return 3;
      }
      const { surfaces } = labelledSurfaces(issue.labels, config);
      createJob(root, newJob(n, surfaces, now, "create"));
      console.log(`${jobId(n)} created in queued, surfaces ${surfaces.join(", ")}`);
      return 0;
    }

    case "queue": {
      const repo = gh.repoOf(root);
      const jobs = listJobs(root);
      const rows = planQueue({
        issues: gh.listQueued(repo, config.queueLabel, root),
        jobs, config, roles: agentRoles(root),
        replied: (job) => hasReply(job, gh.getIssue(repo, job.issue, root).comments),
        prMerged: (job) => job.pr !== null && gh.prMergedAt(repo, job.pr, root) !== null,
      });
      for (const r of rows) console.log(formatRow(r));
      return 0;
    }

    case "intake": {
      const n = issueArg(args[0]);
      // Before any network call; createJob below is the atomic guard.
      if (jobExists(root, jobId(n))) throw JobExists.of(root, jobId(n), n);
      const repo = gh.repoOf(root);
      const issue = gh.getIssue(repo, n, root);
      const problems = checkIntake(issue, config);
      if (problems.length > 0) {
        console.error(`#${n} is not ready:\n- ${problems.join("\n- ")}`);
        return 3;
      }
      const statuses = classifyBlockers(gh.getBlockers(repo, n, root), gh.getMergedPrs(repo, loadWorktreeConfig(root).base, root));
      if (!isUnblocked(statuses)) {
        for (const s of statuses.filter((x) => x.status !== "merged")) {
          console.error(
            s.status === "open"
              ? `#${n} is blocked: #${s.blocker} is still open`
              : `#${n} is blocked: #${s.blocker} is closed but no merged PR has a <type>/${s.blocker}-<slug> branch (reported, not guessed)`,
          );
        }
        return 3;
      }
      const { surfaces } = labelledSurfaces(issue.labels, config);
      let job = transition(newJob(n, surfaces, now, "intake"), "intake", config, "intake", now);
      createJob(root, job);
      console.log(`${jobId(n)} created, stage ${job.stage}, surfaces ${surfaces.join(", ")}`);
      return 0;
    }

    case "intake-record": {
      const n = issueArg(args[0]);
      if (!args[1]) throw new Usage("a run result file is required");
      let run: unknown;
      try {
        run = JSON.parse(fs.readFileSync(args[1], "utf8"));
      } catch (e) {
        run = { unreadable: String(e instanceof Error ? e.message : e) }; // fails closed in acceptRun
      }
      const r = recordIntake(root, n, run, config, now);
      if (!r.recorded) {
        console.error(`intake result refused, nothing recorded: ${r.reason}`);
        return 3;
      }
      for (const o of r.decision.overrides) console.log(`override: ${o}`);
      console.log(`intake: ${r.decision.verdict} (risk ${r.decision.risk})`);
      // After the verdict is on the job, never before: a failed post cannot lose the verdict.
      const c = postIntakeComment(root, n, r.verdictIndex, r.decision, r.result, (body) => gh.postComment(gh.repoOf(root), n, body, root), now);
      console.log(c.posted ? `commented on #${n}` : `no comment: ${c.why}`);
      return 0;
    }

    case "intake-run": {
      const n = issueArg(args[0]);
      const repo = gh.repoOf(root);
      const issue = gh.getIssue(repo, n, root);
      const parentBody = issue.parentIssueUrl === null ? null : gh.getParentBody(issue.parentIssueUrl, root);
      const r = runIntake(root, issue, parentBody, config, {
        readVersion: () => {
          const p = spawnSync("claude", ["--version"], { encoding: "utf8" });
          return p.error || p.status !== 0 ? null : p.stdout;
        },
        runClaude: (cargs, prompt) => {
          const p = spawnSync("claude", cargs, { cwd: root, input: prompt, encoding: "utf8", timeout: 300_000 });
          return p.error || p.status !== 0 ? null : p.stdout; // fail closed on a non-zero exit
        },
        postComment: (body) => gh.postComment(repo, n, body, root),
        clock: () => new Date(),
      }, now);
      if (!r.ok) {
        console.error(`intake run refused, nothing recorded: ${r.reason}`);
        return 3;
      }
      for (const o of r.decision.overrides) console.log(`override: ${o}`);
      console.log(`intake: ${r.decision.verdict} (risk ${r.decision.risk}), ${jobId(n)} is now ${r.stage}`);
      console.log(r.commented ? `commented on #${n}` : `no comment: ${r.why}`);
      return 0;
    }

    case "intake-post": {
      const n = issueArg(args[0]);
      const c = postRecordedIntake(root, n, config, (body) => gh.postComment(gh.repoOf(root), n, body, root), now);
      console.log(c.posted ? `commented on #${n}` : `no comment: ${c.why}`);
      return c.posted ? 0 : 3;
    }

    case "build-run": {
      const n = issueArg(args[0]);
      const repo = gh.repoOf(root);
      const r = runBuild(root, n, config, loadChecks(root), {
        worktree: (issue) => makeWorktree(root, issue),
        clock: () => new Date(),
        open: (issue, wt) => {
          const { spec, from } = jobSandbox(root, issue, "build", wt);
          return openBuildBox(realSbx(), spec, from);
        },
        changed: (wt) => changedFiles(wt.path, wt.base),
        publish: (wt, text) => publishBranch(wt.path, wt.branch, wt.base, repo, text),
        observe: (wt, branch, issue) => observeBranch(wt, branch, issue, repo),
      }, now);
      if (!r.ok) {
        console.error(`build run refused, nothing recorded: ${r.reason}`);
        return 3;
      }
      console.log(`build: STATUS ${r.status}, ${jobId(n)} is now ${r.stage}${r.costUsd === null ? "" : `, cost $${r.costUsd}`}`);
      if (r.problem !== null) console.error(`warning, the move was recorded: ${r.problem}`); // the verdict is saved, so this is not a refusal
      if (r.refused !== null) {
        console.error(`not moved to gate: ${r.refused}`);
        return 3;
      }
      return 0;
    }

    case "review-run": {
      const n = issueArg(args[0]);
      const r = await runReviews(root, n, config, {
        readVersion: () => {
          const p = spawnSync("claude", ["--version"], { encoding: "utf8" });
          return p.error || p.status !== 0 ? null : p.stdout;
        },
        worktree: (issue) => makeWorktree(root, issue),
        clock: () => new Date(),
        diff: branchDiff,
        app: sandboxApp(realSbx(), root, n),
        // Async, so the reviewers run side by side; a failed exit or a timeout is never accepted.
        runClaude: (cargs, prompt, cwd) => new Promise((resolve) => {
          const child = spawn("claude", cargs, { cwd, stdio: ["pipe", "pipe", "ignore"], timeout: REVIEW_TIMEOUT_MS });
          const out: Buffer[] = [];
          child.stdout.on("data", (d: Buffer) => out.push(d));
          child.on("error", () => resolve(null));
          child.on("close", (code) => resolve(outputOf(code, Buffer.concat(out).toString("utf8"))));
          child.stdin.on("error", () => { /* the child exited before reading the prompt: close reports it */ });
          child.stdin.end(prompt);
        }),
      }, now);
      if (!r.ok) {
        console.error(`review run refused, nothing recorded: ${r.reason}`);
        return 3;
      }
      if (r.added.surfaces.length > 0) {
        console.log(`the diff added: ${r.added.surfaces.join(", ")}${r.added.risk === null ? "" : ` (risk ${r.added.risk.from} -> ${r.added.risk.to})`}`);
      }
      for (const v of r.reviews) console.log(`${v.agent}: ${v.verdict}${v.costUsd === null ? "" : `, cost $${v.costUsd}`}`);
      for (const f of r.failed) console.error(`${f.agent}: not recorded: ${f.reason}`);
      for (const p of r.problems) console.error(`${p}; do it by hand`);
      console.log(`${jobId(n)} is now ${r.stage}`);
      return r.failed.length > 0 ? 3 : r.problems.length === 0 ? 0 : 1;
    }

    case "approve-run": {
      const n = issueArg(args[0]);
      const repo = gh.repoOf(root);
      const r = runApprover(root, n, config, {
        readVersion: () => {
          const p = spawnSync("claude", ["--version"], { encoding: "utf8" });
          return p.error || p.status !== 0 ? null : p.stdout;
        },
        worktree: (issue) => makeWorktree(root, issue),
        clock: () => new Date(),
        runClaude: (cargs, prompt, cwd) => {
          const p = spawnSync("claude", cargs, { cwd, input: prompt, encoding: "utf8", timeout: APPROVE_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
          return p.error || p.status !== 0 ? null : p.stdout; // fail closed on a non-zero exit
        },
        markReady: (pr) => gh.markPrReady(repo, pr, root),
        postComment: (pr, body) => gh.postComment(repo, pr, body, root),
      }, now);
      if (!r.ok) {
        console.error(`approve run refused, nothing recorded: ${r.reason}`);
        return 3;
      }
      console.log(`approver: ${r.verdict}, ${jobId(n)} is now ${r.stage}${r.costUsd === null ? "" : `, cost $${r.costUsd}`}`);
      for (const p of r.problems) console.error(`${p}; do it by hand`);
      return r.problems.length === 0 ? 0 : 1;
    }

    case "merge": {
      const n = issueArg(args[0]);
      const repo = gh.repoOf(root);
      const chain = loadWorktreeConfig(root);
      const checks = readChecks(root);
      const r = runMerge(root, n, loadJobConfig(root, checks), {
        worktree: (issue) => makeWorktree(root, issue),
        sync: syncBranch,
        // The checks come from the main checkout, never from the branch they judge. They are the ones the mark was read
        // from, so never null here: without them the merge was refused.
        gate: (wt, round) => runGate({ checks: checks as Checks, worktree: wt, open: () => {
          const { spec, from } = jobSandbox(root, n, "gate", { path: wt, branch: nameBranch(root, n), base: chain.base });
          return openCheckBox(realSbx(), spec, from);
        }, protectedPaths: config.protectedPaths, base: chain.base, round, phase: "pre-merge" }),
        push: pushBranch,
        prMergedAt: (pr) => gh.prMergedAt(repo, pr, root),
        clock: () => new Date(),
        markReady: (pr) => gh.markPrReady(repo, pr, root),
        ...checksWait({ gh: gh.checksGh(root), repo, chain, rerun: (sha, contexts) => gh.rerunCancelled(repo, sha, contexts, root), sleep: sleepSync, now: () => Date.now() }),
        mergeMethod: (head) => mergeMethodOf(root, head),
        mergePr: (pr, method, sha) => gh.mergePr(repo, pr, method, sha, root),
        postComment: (pr, body) => gh.postComment(repo, pr, body, root),
        closeIssue: (issue) => gh.closeIssue(repo, issue, root),
        removeLabel: (issue, label) => gh.removeLabel(repo, issue, label, root),
        cleanup: (issue) => cleanupIssue(root, issue),
        sleep: sleepSync,
      }, now);
      if (!r.ok) {
        console.error(`merge refused, nothing changed: ${r.reason}`);
        return 3;
      }
      if (r.outcome === "needs-human") console.error(`${jobId(n)} is now needs-human: ${r.reason}`);
      else console.log(mergeLine(n, r));
      for (const p of r.problems) console.error(`${p}; do it by hand`);
      return r.outcome === "needs-human" ? 3 : r.problems.length === 0 ? 0 : 1;
    }

    case "show":
      console.log(JSON.stringify(readJob(root, jobId(issueArg(args[0]))), null, 2));
      return 0;

    case "report":
      console.log(reportLine(readJob(root, jobId(issueArg(args[0])))));
      return 0;

    case "list":
      for (const j of listJobs(root)) console.log(`${jobId(j.issue)}\t${j.stage}\tround ${j.round}\t${j.surfaces.join(",")}\t${j.risk ?? "-"}\t${costOf(j).toFixed(2)}`);
      return 0;

    case "verdict": {
      const job = readJob(root, jobId(issueArg(args[0])));
      const agent = args[1];
      if (!agent) throw new Usage("an agent name is required");
      const verdict = Verdict.parse(args[2]);
      const risk = flag(args, "risk");
      writeJob(root, recordVerdict(job, agent, verdict, now, risk ? Risk.parse(risk) : undefined));
      console.log(`${agent}: ${verdict}`);
      return 0;
    }

    case "stub": {
      const job = readJob(root, jobId(issueArg(args[0])));
      const agent = args[1];
      if (!agent) throw new Usage("an agent name is required");
      const v = stubVerdict(agent, job);
      writeJob(root, recordVerdict(job, agent, v.verdict, now, v.risk));
      console.log(`${agent}: ${v.verdict} (stub)`);
      return 0;
    }

    case "advance": {
      const n = issueArg(args[0]);
      const to = Stage.parse(args[1]);
      let job = readJob(root, jobId(n));
      const prFlag = flag(args, "pr");
      if (prFlag) job = { ...job, pr: Number(prFlag) };
      // The one fact the spine has to look up itself: has a human merged the PR?
      const mergedAt = to === "merged" && job.pr !== null ? gh.prMergedAt(gh.repoOf(root), job.pr, root) : null;
      const facts: Facts = mergedAt === null ? {} : { prMerged: true, mergedAt };
      if (job.stage === "build" && to === "gate") {
        const wt = flag(args, "worktree");
        if (!wt) throw new Usage("build -> gate needs --worktree <path>: the spine looks at the branch, the PR and the tree itself");
        const file = path.join(root, "factory/jobs", jobId(n), BUILD_FILE);
        const report = fs.existsSync(file) ? parseBuildMd(fs.readFileSync(file, "utf8")) : null;
        const branch = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: wt, encoding: "utf8" }).stdout.trim();
        if (branch === "" || branch === "HEAD") throw new Usage(`${wt} is not on a branch (detached HEAD); the PR is looked up by branch`);
        facts.build = { ...observeBranch(wt, branch, n, gh.repoOf(root)), report };
      }
      // A job coming back to work takes a slot like a new one: concurrency is a rule of the spine, not of the skill.
      const full = slotRefusal(job.stage, to, listJobs(root), agentRoles(root), config);
      if (full !== null) throw new IllegalMove(job.stage, to, full);
      job = transition(job, to, config, flag(args, "by") ?? "orchestrator", now, facts);
      writeJob(root, job);
      console.log(`${jobId(n)}: ${job.stage} (round ${job.round})`);
      return 0;
    }

    case "reviewers": {
      const job = readJob(root, jobId(issueArg(args[0])));
      const reviewers = reviewersOf(job, config);
      if (reviewers === null) throw new IllegalMove(job.stage, job.stage, "no risk yet: run intake first");
      console.log(reviewers.join("\n"));
      return 0;
    }

    case "resume": {
      const job = readJob(root, jobId(issueArg(args[0])));
      console.log(`${jobId(job.issue)} is in ${job.stage}, round ${job.round}: ${nextAction(job)}`);
      return 0;
    }

    case "reconcile": {
      const n = issueArg(args[0]);
      const repo = gh.repoOf(root);
      const r = reconcileJob(root, n, config, {
        prMergedAt: (pr) => gh.prMergedAt(repo, pr, root),
        closeIssue: (issue) => gh.closeIssue(repo, issue, root),
        removeLabel: (issue, label) => gh.removeLabel(repo, issue, label, root),
        cleanup: (issue) => cleanupIssue(root, issue),
      }, now);
      console.log(`${jobId(n)}: merged${r.closed ? `, #${n} closed` : ""}`);
      for (const p of r.problems) console.error(`${p}; do it by hand`);
      return r.problems.length === 0 ? 0 : 1;
    }

    case "feedback": {
      const n = issueArg(args[0]);
      const job = feedback(root, n, fs.readFileSync(0, "utf8"), flag(args, "by") ?? operator(), config, agentRoles(root), now);
      console.log(`${jobId(n)}: build (round ${job.round}), feedback saved`);
      return 0;
    }

    case "reject": {
      const n = issueArg(args[0]);
      const repo = gh.repoOf(root);
      const r = rejectJob(root, n, fs.readFileSync(0, "utf8"), flag(args, "by") ?? operator(), config, {
        postComment: (body) => gh.postComment(repo, n, body, root),
        closePr: (pr) => gh.closePr(repo, pr, root),
        removeLabel: (label) => gh.removeLabel(repo, n, label, root),
        cleanup: (issue) => cleanupIssue(root, issue),
      }, now);
      console.log(`${jobId(n)}: rejected`);
      for (const p of r.problems) console.error(`${p}; do it by hand`);
      return r.problems.length === 0 ? 0 : 1;
    }

    case "answer": {
      const n = issueArg(args[0]);
      answerJob(root, n, fs.readFileSync(0, "utf8"), flag(args, "by") ?? operator(), { postComment: (body) => gh.postComment(gh.repoOf(root), n, body, root) });
      console.log(`${jobId(n)}: answer posted on #${n}; the queue resumes it`);
      return 0;
    }

    case "new-issue": {
      const surfaces = flag(args, "surface");
      if (!surfaces || surfaces.startsWith("--")) throw new Usage("new-issue needs --surface <name>[,<name>...]");
      const spec = newIssue(fs.readFileSync(0, "utf8"), surfaces, config);
      console.log(gh.createIssue(gh.repoOf(root), spec.title, spec.body, spec.labels, root));
      return 0;
    }

    case "summary": {
      const wanted = args.map((a) => issueArg(a));
      const jobs = listJobs(root).filter((j) => wanted.length === 0 || wanted.includes(j.issue)).sort((a, b) => a.issue - b.issue);
      console.log(summaryTable(jobs));
      return 0;
    }

    case "reopen": {
      const n = issueArg(args[0]);
      const reason = flag(args, "reason");
      const by = flag(args, "by");
      if (!reason || !by || reason.startsWith("--") || by.startsWith("--")) throw new Usage('reopen needs --reason "<text>" and --by <name>');
      const before = readJob(root, jobId(n));
      const full = slotRefusal(before.stage, "intake", listJobs(root), agentRoles(root), config);
      if (full !== null) throw new IllegalMove(before.stage, "intake", full);
      const job = reopen(before, reason, by, now);
      writeJob(root, job);
      console.log(`${jobId(n)}: reopened to ${job.stage} by ${by}`);
      return 0;
    }

    default:
      throw new Usage("usage: init | create | queue | intake | intake-record | intake-run | intake-post | build-run | review-run | approve-run | merge | show | list | verdict | stub | advance | reviewers | resume | feedback | reject | answer | new-issue | summary | reopen | reconcile");
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  if (e instanceof Usage) {
    console.error(`job: ${e.message}`);
    process.exitCode = 2;
  } else if (e instanceof IllegalMove || e instanceof JobExists) {
    console.error(`job: ${e.message}`);
    process.exitCode = 3;
  } else {
    console.error(`job: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
