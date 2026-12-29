// `job merge`, with the git and GitHub calls stubbed: no model, no network, no real repository.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import { mergeLine, mergeRefusal, reconcileJob, runMerge, type MergeDeps } from "../src/merge.ts";
import { CHECKS_TIMEOUT_MS, checksWait } from "../src/merge-checks.ts";
import { pushBranch, pushRefusal, syncBranch } from "../src/merge-observe.ts";
import { acquireLock } from "../src/lock.ts";
import { ConfigSchema, type GateResult, type Job } from "../src/schemas.ts";
import { recordVerdict } from "../src/stages.ts";
import { createJob, newJob, readJob } from "../src/store.ts";

const factoryDir = path.resolve(import.meta.dirname, "..");
const base = ConfigSchema.parse(JSON.parse(fs.readFileSync(path.join(factoryDir, "config.json"), "utf8")));
const on = { ...base, autoMerge: true, autoMergeProblem: null };
const off = { ...base, autoMerge: false, autoMergeProblem: null };
const now = new Date("2026-12-16T00:00:00Z");

const gateResult = (over: Partial<GateResult> = {}): GateResult => ({ round: 1, phase: "pre-merge", passed: true, at: now.toISOString(), protectedViolations: [], results: [], ...over });

function setup(over: Partial<Job> = {}, approver: "APPROVE" | "ESCALATE" | null = "APPROVE"): string {
  const root = tempDir("merge-test-");
  let job: Job = { ...newJob(7, ["docs"], now, "t"), stage: "approve", risk: "low", pr: 12, ...over };
  if (approver !== null) job = recordVerdict(job, "approver", approver, now);
  createJob(root, job);
  return root;
}

/** Stub git and GitHub: every call is logged in order, and each can be made to fail. */
function stub(over: Partial<MergeDeps> = {}, state: { merged?: boolean; mergedAt?: string } = {}) {
  const log: string[] = [];
  const deps: MergeDeps = {
    clock: () => now,
    worktree: () => ({ path: "/wt", branch: "feat/7-x", base: "main" }),
    sync: () => { log.push("sync"); return { ok: true, head: "abc123" }; },
    gate: (_wt, round) => { log.push("gate"); return gateResult({ round }); },
    push: (_wt, branch) => { log.push(`push ${branch}`); },
    prMergedAt: () => (state.merged === true ? state.mergedAt ?? now.toISOString() : null),
    markReady: (pr) => { log.push(`ready ${pr}`); return true; },
    checksMs: CHECKS_TIMEOUT_MS,
    awaitChecks: ({ sha }) => { log.push(`checks ${sha}`); return { ok: true }; },
    mergeMethod: () => null,
    mergePr: (pr, method, sha) => { log.push(`merge ${pr} ${method} ${sha}`); state.merged = true; },
    postComment: (pr, body) => { log.push(`comment ${pr}: ${body}`); },
    closeIssue: (n) => { log.push(`close ${n}`); },
    removeLabel: (n, label) => { log.push(`unlabel ${n} ${label}`); },
    cleanup: (n) => { log.push(`cleanup ${n}`); return []; },
    sleep: () => { log.push("sleep"); },
    ...over,
  };
  return { deps, log };
}

describe("runMerge: the path", () => {
  it("syncs, gates, pushes, readies and merges in that order, then moves to merged and closes the issue", () => {
    const root = setup();
    const s = stub();
    const r = runMerge(root, 7, on, s.deps, now);
    assert.deepEqual(r, { ok: true, stage: "merged", outcome: "merged", reason: null, closed: true, problems: [] });
    assert.deepEqual(s.log, ["sync", "gate", "push feat/7-x", "ready 12", "checks abc123", "merge 12 squash abc123", "close 7", "unlabel 7 ready-for-factory", "cleanup 7"]);
    const job = readJob(root, "issue-7");
    assert.equal(job.stage, "merged");
    assert.deepEqual([job.gate?.phase, job.gate?.passed], ["pre-merge", true]);
    assert.deepEqual(job.history.map((h) => h.stage).slice(-2), ["merging", "merged"]);
    assert.ok(!fs.existsSync(path.join(root, "factory/jobs/issue-7/merge.lock")), "the lock is released");
  });

  it("uses the configured merge method, and merges only the head it gated", () => {
    const root = setup();
    const s = stub();
    runMerge(root, 7, { ...on, mergeMethod: "rebase" }, s.deps, now);
    assert.ok(s.log.includes("merge 12 rebase abc123"));
  });

  it("the repo's own answer for the gated head goes before the configured method, and is asked for after the checks", () => {
    const s = stub();
    s.deps.mergeMethod = (head) => { s.log.push(`ask ${head}`); return "merge"; };
    runMerge(setup(), 7, on, s.deps, now);
    assert.deepEqual(s.log.slice(4, 7), ["checks abc123", "ask abc123", "merge 12 merge abc123"]);
  });

  it("a job left in merging by a crash is resumed", () => {
    const root = setup({ stage: "merging" });
    const r = runMerge(root, 7, on, stub().deps, now);
    assert.ok(r.ok && r.outcome === "merged");
  });
});

describe("runMerge: the merged stamp is when it merged (#144)", () => {
  it("stamps each step with the clock then, and merged with the host's merged_at, equal to finishedAt", () => {
    const root = setup();
    let t = now.getTime();
    const tick = () => new Date((t += 20_000));
    const hostTime = "2026-12-16T00:01:05.000Z";
    const s = stub({ clock: tick, awaitChecks: () => { t += 60_000; return { ok: true }; } }, { mergedAt: hostTime });
    const r = runMerge(root, 7, on, s.deps, now);
    assert.ok(r.ok && r.outcome === "merged", JSON.stringify(r));
    const job = readJob(root, "issue-7");
    const at = (stage: string) => job.history.filter((h) => h.stage === stage).at(-1)?.at as string;
    assert.ok(Date.parse(at("merging")) > now.getTime(), "merging is stamped by the clock, not the start");
    assert.equal(at("merged"), hostTime);
    assert.ok(Date.parse(at("merged")) > Date.parse(at("merging")));
    assert.equal(job.timings.finishedAt, at("merged"));
  });

  it("an already merged PR is stamped with the host's time too", () => {
    const root = setup();
    const hostTime = "2026-12-15T23:00:00.000Z";
    runMerge(root, 7, on, stub({}, { merged: true, mergedAt: hostTime }).deps, now);
    const job = readJob(root, "issue-7");
    assert.equal(job.history.at(-1)?.at, hostTime);
    assert.equal(job.timings.finishedAt, hostTime);
  });
});

describe("a merged job's issue loses the queue label (#145)", () => {
  it("a failing label call is a problem and the job is still merged", () => {
    const root = setup();
    const s = stub({ removeLabel: () => { throw new Error("offline"); } });
    const r = runMerge(root, 7, on, s.deps, now);
    assert.ok(r.ok && r.outcome === "merged");
    assert.deepEqual(r.problems, ["could not remove the ready-for-factory label from #7: offline"]);
    assert.equal(readJob(root, "issue-7").stage, "merged");
    assert.ok(s.log.includes("cleanup 7"), "the cleanup still runs");
  });

  it("an already merged PR loses the label too, and a failure there is a problem", () => {
    const root = setup();
    const r = runMerge(root, 7, on, stub({ removeLabel: () => { throw new Error("offline"); } }, { merged: true }).deps, now);
    assert.ok(r.ok && r.outcome === "already-merged");
    assert.equal(r.problems.length, 1);
  });
});

describe("job merge reports the issue closed only when the close succeeded (#154)", () => {
  const failing = { closeIssue: () => { throw new Error("offline"); } };
  it("a failing close on a merge: closed is false, the close is a problem, the job is merged", () => {
    const root = setup();
    const r = runMerge(root, 7, on, stub(failing).deps, now);
    assert.ok(r.ok && r.outcome === "merged");
    assert.equal(r.closed, false);
    assert.deepEqual(r.problems, ["could not close #7: offline"]);
    assert.equal(readJob(root, "issue-7").stage, "merged");
    assert.equal(mergeLine(7, r), "issue-7: merged");
  });
  it("a failing close on an already merged PR: closed is false and the close is a problem", () => {
    const root = setup();
    const r = runMerge(root, 7, on, stub(failing, { merged: true }).deps, now);
    assert.ok(r.ok && r.outcome === "already-merged");
    assert.equal(r.closed, false);
    assert.deepEqual(r.problems, ["could not close #7: offline"]);
    assert.equal(mergeLine(7, r), "issue-7: merged (the PR was already merged)");
    assert.equal(readJob(root, "issue-7").stage, "merged");
  });
  it("a successful close is printed on both outcomes", () => {
    assert.equal(mergeLine(7, { stage: "merged", outcome: "merged", closed: true }), "issue-7: merged, #7 closed");
    assert.equal(mergeLine(7, { stage: "merged", outcome: "already-merged", closed: true }), "issue-7: merged (the PR was already merged), #7 closed");
  });
  it("a merge that went to needs-human closed nothing", () => {
    const r = runMerge(setup(), 7, on, stub({ push: () => { throw new Error("x"); } }).deps, now);
    assert.ok(r.ok && r.outcome === "needs-human");
    assert.equal(r.closed, false);
  });
});

describe("reconcileJob: a person merged the PR", () => {
  const hostTime = "2026-12-15T23:00:00.000Z";
  const recon = (over: Partial<Parameters<typeof reconcileJob>[3]> = {}) => {
    const log: string[] = [];
    const deps = {
      prMergedAt: (pr: number) => { log.push(`asked ${pr}`); return hostTime; },
      closeIssue: (n: number) => { log.push(`close ${n}`); },
      removeLabel: (n: number, label: string) => { log.push(`unlabel ${n} ${label}`); },
      cleanup: (n: number) => { log.push(`cleanup ${n}`); return []; },
      ...over,
    };
    return { deps, log };
  };

  it("writes merged at the host's merged_at, closes the issue and removes the queue label (#144, #145)", () => {
    const root = setup({ stage: "needs-human" });
    const r = recon();
    const out = reconcileJob(root, 7, off, r.deps, now);
    assert.deepEqual(out, { closed: true, problems: [] });
    assert.deepEqual(r.log, ["asked 12", "close 7", "unlabel 7 ready-for-factory", "cleanup 7"]);
    const job = readJob(root, "issue-7");
    assert.equal(job.stage, "merged");
    assert.equal(job.history.at(-1)?.at, hostTime);
    assert.equal(job.timings.finishedAt, hostTime);
  });

  it("a failing label call is a problem; the job is merged and the cleanup still runs", () => {
    const root = setup({ stage: "needs-human" });
    const r = recon({ removeLabel: () => { throw new Error("offline"); } });
    const out = reconcileJob(root, 7, off, r.deps, now);
    assert.deepEqual(out.problems, ["could not remove the ready-for-factory label from #7: offline"]);
    assert.equal(out.closed, true, "the issue did close");
    assert.equal(readJob(root, "issue-7").stage, "merged");
    assert.ok(r.log.includes("cleanup 7"));
  });

  it("a failing close is a problem, not closed, and the label and cleanup still run", () => {
    const root = setup({ stage: "needs-human" });
    const r = recon({ closeIssue: () => { throw new Error("offline"); } });
    const out = reconcileJob(root, 7, off, r.deps, now);
    assert.deepEqual(out, { closed: false, problems: ["could not close #7: offline"] });
    assert.equal(readJob(root, "issue-7").stage, "merged");
    assert.deepEqual(r.log, ["asked 12", "unlabel 7 ready-for-factory", "cleanup 7"]);
  });

  it("a cleanup problem alone still reports the issue closed", () => {
    const root = setup({ stage: "needs-human" });
    const out = reconcileJob(root, 7, off, recon({ cleanup: () => ["worktree has uncommitted files"] }).deps, now);
    assert.deepEqual(out, { closed: true, problems: ["worktree has uncommitted files"] });
  });

  it("a retry on a job already merged does not ask the host again, and still closes and unlabels", () => {
    const root = setup({ stage: "needs-human" });
    reconcileJob(root, 7, off, recon().deps, now);
    const r = recon();
    reconcileJob(root, 7, off, r.deps, now);
    assert.deepEqual(r.log, ["close 7", "unlabel 7 ready-for-factory", "cleanup 7"]);
  });
});

describe("runMerge: one merge at a time per repository (#119)", () => {
  const repoLock = (root: string) => path.join(root, "factory/jobs/merge.lock");

  it("a job waits for the repo's merge turn, then syncs against the base the other job left", () => {
    const root = setup();
    // Another job is mid-merge: it holds the repo lock until its merge lands, which moves the base.
    assert.equal(acquireLock(repoLock(root), now), null);
    let base = 1;
    const state = { merged: false };
    const s = stub({
      sync: () => { s.log.push(`sync@${base}`); return { ok: true, head: `head-on-${base}` }; },
      sleep: () => { s.log.push("sleep"); base = 2; fs.rmSync(repoLock(root), { force: true }); },
      mergePr: (pr, _m, sha) => {
        if (sha !== `head-on-${base}`) throw new Error("the head is behind the base");
        s.log.push(`merge ${pr} ${sha}`);
        state.merged = true;
      },
      prMergedAt: () => (state.merged ? now.toISOString() : null),
    });
    const r = runMerge(root, 7, on, s.deps, now);
    assert.ok(r.ok && r.outcome === "merged", JSON.stringify(r));
    assert.deepEqual(s.log.slice(0, 2), ["sleep", "sync@2"]);
    assert.ok(s.log.includes("checks head-on-2"), "the checks run on the head that is merged");
    assert.ok(s.log.includes("merge 12 head-on-2"));
    assert.ok(!fs.existsSync(repoLock(root)), "the repo lock is released");
  });

  it("releases the repo lock when the merge ends in needs-human", () => {
    const root = setup();
    runMerge(root, 7, on, stub({ sync: () => ({ ok: false, reason: "conflict" }) }).deps, now);
    assert.ok(!fs.existsSync(repoLock(root)));
  });

  it("gives up after the bounded wait, changing nothing", () => {
    const root = setup();
    assert.equal(acquireLock(repoLock(root), now), null);
    const s = stub();
    const r = runMerge(root, 7, on, s.deps, now);
    assert.ok(!r.ok && /repo merge lock/.test(r.reason), JSON.stringify(r));
    assert.ok(s.log.filter((l) => l === "sleep").length > 1);
    assert.ok(!s.log.some((l) => l === "sync" || l.startsWith("merge")));
    assert.equal(readJob(root, "issue-7").stage, "approve");
    assert.ok(fs.existsSync(repoLock(root)), "another job's lock is not removed");
  });

  for (const [checksMs, minutes] of [[CHECKS_TIMEOUT_MS, 30], [45 * 60_000, 65]] as const) it(`waits ${minutes} minutes: as long as the other job may wait for its checks, and its work`, () => {
    const root = setup();
    assert.equal(acquireLock(repoLock(root), now), null);
    const r = runMerge(root, 7, on, stub({ checksMs }).deps, now);
    assert.match(r.ok ? "" : r.reason, new RegExp(`after ${minutes} minutes`));
  });

  it("a refusal that is not a stale base still goes to needs-human", () => {
    const root = setup();
    const r = runMerge(root, 7, on, stub({ mergePr: () => { throw new Error("branch rule"); } }).deps, now);
    assert.ok(r.ok && r.outcome === "needs-human" && /branch rule/.test(r.reason ?? ""));
  });
});

describe("runMerge: refusals change nothing", () => {
  const untouched = (root: string, s: ReturnType<typeof stub>, stage: string) => {
    assert.deepEqual(s.log, []);
    assert.equal(readJob(root, "issue-7").stage, stage);
  };
  it("without the approver's APPROVE: none, or ESCALATE", () => {
    for (const verdict of [null, "ESCALATE"] as const) {
      const root = setup({}, verdict);
      const s = stub();
      const r = runMerge(root, 7, on, s.deps, now);
      assert.ok(!r.ok && /approver's APPROVE/.test(r.reason), String(verdict));
      untouched(root, s, "approve");
    }
  });
  it("with autoMerge off, saying who merges and how the job learns of it", () => {
    const root = setup();
    const s = stub();
    const r = runMerge(root, 7, off, s.deps, now);
    assert.ok(!r.ok && /autoMerge is off: a person merges PR #12, then `job reconcile 7`/.test(r.reason));
    untouched(root, s, "approve");
  });
  it("outside approve and merging, and with no PR", () => {
    for (const stage of ["review", "gate", "needs-human", "merged"] as const) {
      const root = setup({ stage });
      const s = stub();
      assert.ok(!runMerge(root, 7, on, s.deps, now).ok, stage);
      untouched(root, s, stage);
    }
    const noPr = setup({ pr: null });
    assert.match((runMerge(noPr, 7, on, stub().deps, now) as { reason: string }).reason, /no PR/);
  });
  it("refuses, moving nothing, while a gate of the same job runs, and holds that lock itself for the whole merge", () => {
    const gateLock = (root: string) => path.join(root, "factory/jobs/issue-7/gate.lock");
    const busy = setup();
    assert.equal(acquireLock(gateLock(busy), now), null);
    const before = readJob(busy, "issue-7");
    const r = runMerge(busy, 7, on, stub().deps, now);
    assert.ok(!r.ok && /gate\.lock/.test(r.reason), JSON.stringify(r));
    assert.deepEqual(readJob(busy, "issue-7"), before);
    assert.ok(fs.existsSync(gateLock(busy)), "the running gate keeps its lock");

    const root = setup();
    const s = stub();
    const gate = s.deps.gate;
    let held = false;
    s.deps.gate = (wt, round) => { held = fs.existsSync(gateLock(root)); return gate(wt, round); };
    assert.ok(runMerge(root, 7, on, s.deps, now).ok);
    assert.ok(held);
    assert.ok(!fs.existsSync(gateLock(root)), "released");
  });

  it("while another merge holds the lock", () => {
    const root = setup();
    assert.equal(acquireLock(path.join(root, "factory/jobs/issue-7/merge.lock"), now), null);
    const s = stub();
    assert.match((runMerge(root, 7, on, s.deps, now) as { reason: string }).reason, /merge\.lock/);
    untouched(root, s, "approve");
  });
  it("mergeRefusal is the one rule", () => {
    const j = recordVerdict({ ...newJob(7, ["docs"], now, "t"), stage: "approve", pr: 3 }, "approver", "APPROVE", now);
    assert.equal(mergeRefusal(j, on), null);
    assert.match(mergeRefusal(j, off) ?? "", /autoMerge is off/);
  });
});

describe("runMerge: what goes wrong moves the job to needs-human with the reason, on the job and on the PR", () => {
  function parked(root: string, s: ReturnType<typeof stub>, why: RegExp) {
    const job = readJob(root, "issue-7");
    assert.equal(job.stage, "needs-human");
    assert.match(job.history.at(-1)?.reason ?? "", why);
    assert.ok(s.log.some((l) => l.startsWith("comment 12:") && why.test(l)), "the reason is on the PR");
    assert.ok(!s.log.some((l) => l.startsWith("merge ")), "nothing was merged");
  }
  it("a conflict with the base: nothing is gated, pushed or merged", () => {
    const root = setup();
    const s = stub({ sync: () => ({ ok: false, reason: "CONFLICT (content): a.ts" }) });
    const r = runMerge(root, 7, on, s.deps, now);
    assert.ok(r.ok && r.outcome === "needs-human");
    parked(root, s, /does not merge cleanly with main: CONFLICT \(content\): a\.ts/);
    assert.ok(!s.log.includes("gate") && !s.log.some((l) => l.startsWith("push")));
  });
  it("a failing pre-merge gate: the result is recorded and nothing is pushed", () => {
    const root = setup();
    const failed = gateResult({ passed: false, results: [{ name: "test", exitCode: 1, durationMs: 5, timedOut: false, tail: "1 failing" }] });
    const s = stub({ gate: () => failed });
    runMerge(root, 7, on, s.deps, now);
    parked(root, s, /pre-merge gate failed[\s\S]*1 failing/);
    assert.equal(readJob(root, "issue-7").gate?.passed, false);
    assert.ok(!s.log.some((l) => l.startsWith("push") || l.startsWith("ready")));
    // job.gate is cleared when a person sends the job back, so the builder reads the failure from here.
    assert.match(fs.readFileSync(path.join(root, "factory/jobs/issue-7/round-1-gate-pre-merge.md"), "utf8"), /1 failing/);
  });
  it("a gate that cannot run", () => {
    const root = setup();
    const s = stub({ gate: () => { throw new Error("spawn failed"); } });
    runMerge(root, 7, on, s.deps, now);
    parked(root, s, /gate could not run: spawn failed/);
  });
  it("a push the remote refuses", () => {
    const root = setup();
    const s = stub({ push: () => { throw new Error("non-fast-forward"); } });
    runMerge(root, 7, on, s.deps, now);
    parked(root, s, /could not push feat\/7-x: non-fast-forward/);
  });
  it("a merge GitHub refuses (a check is required, the head moved, a branch rule)", () => {
    const root = setup();
    const s = stub({ mergePr: () => { throw new Error("405 Required status check is expected"); } });
    runMerge(root, 7, on, s.deps, now);
    parked(root, s, /GitHub refused the merge: 405 Required status check/);
  });
  it("checks that do not pass: the merge is never requested, and the reason is on the job and the PR", () => {
    const root = setup();
    const s = stub({ awaitChecks: () => ({ ok: false, reason: "required check failed: verify" }) });
    runMerge(root, 7, on, s.deps, now);
    parked(root, s, /PR #12 was not merged: required check failed: verify/);
  });
  it("checks that cannot be waited for", () => {
    const root = setup();
    const s = stub({ awaitChecks: () => { throw new Error("rate limited"); } });
    runMerge(root, 7, on, s.deps, now);
    parked(root, s, /could not wait for the required checks on PR #12: rate limited/);
  });
  it("a merge GitHub accepted but does not report merged is not `merged`", () => {
    const root = setup();
    const s = stub({ mergePr: () => { /* returns, but the host never says merged */ } });
    runMerge(root, 7, on, s.deps, now);
    parked(root, s, /does not report it merged/);
  });
  it("no worktree, and a PR that cannot be marked ready", () => {
    const a = setup();
    const sa = stub({ worktree: () => { throw new Error("gone"); } });
    runMerge(a, 7, on, sa.deps, now);
    parked(a, sa, /no worktree to merge from: gone/);
    const b = setup();
    const sb = stub({ markReady: () => { throw new Error("403"); } });
    runMerge(b, 7, on, sb.deps, now);
    parked(b, sb, /could not mark PR #12 ready: 403/);
  });
  it("a failure to comment does not hide the move", () => {
    const root = setup();
    const s = stub({ sync: () => ({ ok: false, reason: "x" }), postComment: () => { throw new Error("502"); } });
    const r = runMerge(root, 7, on, s.deps, now);
    assert.ok(r.ok && r.stage === "needs-human" && /could not comment on PR #12: 502/.test(r.problems[0] ?? ""));
  });
});

describe("runMerge: the repo's command gives no usable answer (#211)", () => {
  it("merges nothing, and a person gets the message", () => {
    const root = setup();
    const s = stub({ mergeMethod: () => { throw new Error("it printed: rebase"); } });
    const r = runMerge(root, 7, on, s.deps, now);
    assert.ok(r.ok && r.outcome === "needs-human");
    assert.match(r.reason as string, /it printed: rebase/);
    assert.equal(s.log.some((l) => l.startsWith("merge ")), false);
    assert.ok(s.log.some((l) => l.startsWith("comment 12: ") && l.includes("it printed: rebase")));
  });
});

describe("runMerge with the real reader and wait", () => {
  /** `awaitChecks` as bin/job gets it, on a fake clock and canned GitHub answers; each script entry is the runs one read lists. */
  function waiting(script: object[][], { named = ["Verify"], classic = [] as string[], minutes = null as number | null } = {}) {
    let t = 0;
    let reads = 0;
    return (log: string[]) => {
      const gh = {
        get: () => ({ protected: true, protection: { required_status_checks: { contexts: classic, checks: [] } } }),
        pages: (route: string): unknown[] => {
          assert.match(route, /^repos\/o\/r\//);
          if (route.includes("/rules/")) return [];
          if (route.includes("/events")) return [{ event: "ready_for_review", created_at: "2026-12-16T00:00:00Z" }];
          if (route.includes("/status")) return [{ statuses: [] }];
          if (route.includes("/actions/runs")) return [{ workflow_runs: [] }];
          log.push(`read ${/commits\/(\w+)\//.exec(route)?.[1]}`);
          return [{ check_runs: script[Math.min(reads++, script.length - 1)] }];
        },
      };
      return checksWait({ gh, repo: "o/r", chain: { requiredChecks: named, checksTimeoutMinutes: minutes }, rerun: () => {}, sleep: (ms) => { t += ms; }, now: () => t });
    };
  }
  const run = (name: string, status: string, conclusion: string | null, id = 1) => ({ id, name, status, conclusion, started_at: "2026-12-16T00:00:05Z", check_suite: { id } });
  const merges = (s: { log: string[] }) => s.log.filter((l) => l.startsWith("merge "));

  it("merges the gated head once the checks, pending at first, pass", () => {
    const root = setup();
    const log: string[] = [];
    const s = stub(waiting([[], [run("Verify", "in_progress", null)], [run("Verify", "completed", "success")]])(log));
    const r = runMerge(root, 7, on, s.deps, now);
    assert.ok(r.ok && r.outcome === "merged");
    assert.deepEqual(log, ["read abc123", "read abc123", "read abc123"]);
    assert.deepEqual(merges(s), ["merge 12 squash abc123"]);
  });
  const parkedBy: Array<[string, RegExp, Partial<MergeDeps>]> = [
    ["a check that never reports", /did not pass within 60s \(no Verify run yet\)/, waiting([[]], { minutes: 1 })([])],
    ["a failing check", /did not pass: Verify concluded failure/, waiting([[run("Verify", "in_progress", null)], [run("Verify", "completed", "failure")]])([])],
    ["one that only classic protection requires, and is missing", /no lint run yet/, waiting([[run("Verify", "completed", "success")]], { classic: ["lint"] })([])],
    ["nothing named and nothing required", /there is no check to wait for/, waiting([[run("Verify", "completed", "success")]], { named: [] })([])],
  ];
  for (const [name, why, wait] of parkedBy) it(`${name}: needs-human, nothing merged`, () => {
    const root = setup();
    const s = stub(wait);
    const r = runMerge(root, 7, on, s.deps, now);
    assert.ok(r.ok && r.outcome === "needs-human");
    assert.match(readJob(root, "issue-7").history.at(-1)?.reason ?? "", why);
    assert.deepEqual(merges(s), []);
  });
  for (const wasDraft of [true, false]) it(`the wait is told which PR and base it is for, and whether the PR was a draft: ${wasDraft}`, () => {
    const asked: unknown[] = [];
    const s = stub({ markReady: () => wasDraft, awaitChecks: (of) => { asked.push(of); return { ok: true }; } });
    runMerge(setup(), 7, on, s.deps, now);
    assert.deepEqual(asked, [{ pr: 12, base: "main", sha: "abc123", fromDraft: wasDraft }]);
  });
});

describe("runMerge: a PR that is already merged is only recorded", () => {
  it("from approve (a person merged it, autoMerge on): no git, no gate, no second merge; the issue is closed", () => {
    const root = setup();
    const s = stub({}, { merged: true });
    const r = runMerge(root, 7, on, s.deps, now);
    assert.deepEqual(r, { ok: true, stage: "merged", outcome: "already-merged", reason: null, closed: true, problems: [] });
    assert.deepEqual(s.log, ["close 7", "unlabel 7 ready-for-factory", "cleanup 7"]);
  });
  it("from merging after the merge went through but the move was not saved (the gate is on the job)", () => {
    const root = setup({ stage: "merging", gate: gateResult() });
    const r = runMerge(root, 7, on, stub({}, { merged: true }).deps, now);
    assert.ok(r.ok && r.outcome === "already-merged");
    assert.equal(readJob(root, "issue-7").stage, "merged");
  });
  it("from merging with no pre-merge gate recorded: a person looks, nothing is claimed", () => {
    const root = setup({ stage: "merging" });
    const r = runMerge(root, 7, on, stub({}, { merged: true }).deps, now);
    assert.ok(r.ok && r.outcome === "needs-human" && /no passing pre-merge gate was recorded/.test(r.reason ?? ""));
  });
});

describe("autoMerge off: a PR a person merges reaches merged by reconcile", () => {
  it("approve -> merged through the stage rules, once the host says merged", async () => {
    const { transition } = await import("../src/stages.ts");
    const root = setup();
    const job = readJob(root, "issue-7");
    assert.throws(() => transition(job, "merged", off, "reconcile", now, { prMerged: false }), /not merged on the git host/);
    assert.equal(transition(job, "merged", off, "reconcile", now, { prMerged: true }).stage, "merged");
  });
});

// --- the real git half, against two throwaway repositories ------------------------------------------

describe("pushRefusal and syncBranch", () => {
  const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  it("never pushes a base branch, a detached head or nothing", () => {
    for (const b of ["main", "master", "develop", "", "HEAD"]) assert.notEqual(pushRefusal(b, "develop"), null, b);
    assert.equal(pushRefusal("feat/7-x", "main"), null);
    assert.throws(() => pushBranch("/nowhere", "main", "main"), /never pushes/);
  });

  const identify = (cwd: string) => { git(cwd, "config", "user.email", "t@t"); git(cwd, "config", "user.name", "t"); git(cwd, "config", "commit.gpgsign", "false"); };

  function repos() {
    const dir = tempDir("sync-test-");
    const origin = path.join(dir, "origin.git");
    const work = path.join(dir, "work");
    git(dir, "init", "--bare", "-b", "main", origin);
    git(dir, "clone", origin, work);
    identify(work);
    fs.writeFileSync(path.join(work, "a.txt"), "one\n");
    git(work, "add", "."); git(work, "commit", "-m", "init"); git(work, "push", "origin", "main");
    git(work, "checkout", "-b", "feat/7-x");
    return { dir, origin, work };
  }
  const advanceMain = (r: ReturnType<typeof repos>, file: string, text: string) => {
    const other = path.join(r.dir, "other");
    if (!fs.existsSync(other)) { git(r.dir, "clone", r.origin, other); identify(other); }
    git(other, "pull", "origin", "main");
    fs.writeFileSync(path.join(other, file), text);
    git(other, "add", "."); git(other, "commit", "-m", `edit ${file}`); git(other, "push", "origin", "main");
  };

  it("brings in a base that moved, and returns the new head", () => {
    const r = repos();
    fs.writeFileSync(path.join(r.work, "b.txt"), "mine\n");
    git(r.work, "add", "."); git(r.work, "commit", "-m", "mine");
    advanceMain(r, "c.txt", "theirs\n");
    const out = syncBranch(r.work, "main");
    assert.ok(out.ok && out.head === git(r.work, "rev-parse", "HEAD"));
    assert.ok(fs.existsSync(path.join(r.work, "c.txt")));
    pushBranch(r.work, "feat/7-x", "main");
    assert.equal(git(r.origin, "rev-parse", "refs/heads/feat/7-x"), git(r.work, "rev-parse", "HEAD"));
  });

  it("a conflict is reported and the tree is left clean, as it was", () => {
    const r = repos();
    fs.writeFileSync(path.join(r.work, "a.txt"), "mine\n");
    git(r.work, "add", "."); git(r.work, "commit", "-m", "mine");
    const before = git(r.work, "rev-parse", "HEAD");
    advanceMain(r, "a.txt", "theirs\n");
    const out = syncBranch(r.work, "main");
    assert.ok(!out.ok && /CONFLICT/.test(out.reason));
    assert.equal(git(r.work, "status", "--porcelain"), "");
    assert.equal(git(r.work, "rev-parse", "HEAD"), before);
  });

  it("a dirty tree is refused before anything is fetched or merged", () => {
    const r = repos();
    fs.writeFileSync(path.join(r.work, "a.txt"), "stray\n");
    const out = syncBranch(r.work, "main");
    assert.ok(!out.ok && /uncommitted changes/.test(out.reason));
  });
});

describe("runMerge: cleanup after the merge (#122)", () => {
  it("cleans up a merged job, and an already-merged one", () => {
    const a = stub();
    runMerge(setup(), 7, on, a.deps, now);
    assert.equal(a.log.at(-1), "cleanup 7");
    const b = stub({}, { merged: true });
    runMerge(setup(), 7, on, b.deps, now);
    assert.equal(b.log.at(-1), "cleanup 7");
  });

  it("reports a cleanup problem without undoing merged", () => {
    const root = setup();
    const r = runMerge(root, 7, on, stub({ cleanup: () => ["/wt has uncommitted or untracked files, so the worktree and branch feat/7-x are kept"] }).deps, now);
    assert.ok(r.ok && r.stage === "merged" && r.outcome === "merged");
    assert.match((r as { problems: string[] }).problems.join(), /uncommitted/);
    assert.equal(readJob(root, "issue-7").stage, "merged");
  });

  it("does no cleanup when the merge goes to needs-human", () => {
    const s = stub({ sync: () => ({ ok: false, reason: "conflict" }) });
    runMerge(setup(), 7, on, s.deps, now);
    assert.ok(!s.log.includes("cleanup 7"));
  });
});
