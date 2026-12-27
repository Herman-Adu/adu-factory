// The dashboard: markdown that never emits markup, a model read through the spine's schemas,
// a server that refuses paths outside a job folder, pushes changes, and writes nothing.
// No model, no network beyond loopback.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import { Refused, jobFolder, listFiles, readJobFile } from "../dashboard/files.ts";
import { renderMarkdown } from "../dashboard/markdown.ts";
import { readBoard } from "../dashboard/model.ts";
import { startDashboard, type Dashboard } from "../dashboard/server.ts";
import { summaryTable } from "../src/queue.ts";
import { loadConfig, newJob, writeJob } from "../src/store.ts";
import type { Job } from "../src/schemas.ts";

const template = path.resolve(import.meta.dirname, "../..");
const config = loadConfig(template);
const at = new Date("2026-12-01T00:00:00Z");

function sandbox() {
  const root = tempDir("dash-");
  fs.mkdirSync(path.join(root, "factory/jobs"), { recursive: true });
  return root;
}
const folder = (root: string, n: number) => path.join(root, "factory/jobs", `issue-${n}`);
const put = (root: string, n: number, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(folder(root, n), rel)), { recursive: true });
  fs.writeFileSync(path.join(folder(root, n), rel), text);
};
const job = (n: number, patch: Partial<Job> = {}): Job => ({ ...newJob(n, ["docs"], at, "test"), ...patch });
const save = (root: string, j: Job) => writeJob(root, j);
const verdict = (agent: string, round: number, v: Job["verdicts"][number]["verdict"], costUsd?: number): Job["verdicts"][number] =>
  ({ agent, round, verdict: v, at: at.toISOString(), ...(costUsd === undefined ? {} : { costUsd }) });

describe("markdown", () => {
  it("shows a <script> as text, never as markup", () => {
    const { bodyHtml, summaryHtml } = renderMarkdown("# <script>alert(1)</script>\n\n## Summary\n- <img src=x onerror=alert(1)>\n\ntext <b>bold</b> **ok** `<i>`\n\n```\n<script>x</script>\n```\n");
    for (const html of [bodyHtml, summaryHtml ?? ""]) {
      assert.ok(!/<script|<img|<b>|<i>/.test(html), html);
    }
    assert.match(bodyHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(summaryHtml ?? "", /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(summaryHtml ?? "", /<strong>ok<\/strong>/);
  });

  it("links only http(s), and escapes the url", () => {
    const { bodyHtml } = renderMarkdown('[a](javascript:alert(1)) [b](https://x.test/?q="><script>) [c](https://ok.test/a&b)');
    assert.ok(!bodyHtml.includes('href="javascript'));
    assert.ok(!/<script/.test(bodyHtml));
    assert.match(bodyHtml, /<a href="https:\/\/ok\.test\/a&amp;b"/);
  });

  it("pulls the Summary section out to show first, and leaves the rest", () => {
    const { summaryHtml, bodyHtml } = renderMarkdown("# T\n\nintro\n\n## Summary\n- one\n- two\n\n## Detail\nmore\n");
    assert.match(summaryHtml!, /<li[^>]*>one<\/li><li[^>]*>two<\/li>/);
    assert.ok(!bodyHtml.includes("one"));
    assert.match(bodyHtml, /intro/);
    assert.match(bodyHtml, /more/);
    assert.equal(renderMarkdown("# T\nno summary").summaryHtml, null);
  });

  it("renders tables, task lists and quotes with escaped cells", () => {
    const { bodyHtml } = renderMarkdown("| a | b |\n|---|---|\n| <u>1</u> | 2 |\n\n- [x] done\n- [ ] todo\n\n> quoted <b>\n");
    assert.match(bodyHtml, /<th>a<\/th>/);
    assert.match(bodyHtml, /<td>&lt;u&gt;1&lt;\/u&gt;<\/td>/);
    assert.match(bodyHtml, /class="task done"/);
    assert.match(bodyHtml, /<blockquote><p>quoted &lt;b&gt;<\/p><\/blockquote>/);
  });
});

describe("the board model", () => {
  it("builds cards from job.json alone: chips, cost, risk, links, flags", () => {
    const root = sandbox();
    save(root, job(5, {
      stage: "needs-human", risk: "high", pr: 12, round: 2, budgetStart: 1,
      gate: { round: 2, phase: "pre-review", passed: true, at: at.toISOString(), protectedViolations: [], results: [] },
      verdicts: [
        verdict("intake", 1, "PROCEED", 0.5),
        verdict("reviewer-spec", 1, "CHANGES", 0.25),
        verdict("reviewer-standards", 1, "APPROVE", 0.25),
        verdict("reviewer-spec", 2, "APPROVE"),
      ],
    }));
    put(root, 5, "issue.md", "# Fix the thing\n\nbody\n");
    const { jobs, problems, totals } = readBoard(root, config, "o/r");
    assert.deepEqual(problems, []);
    const j = jobs[0]!;
    assert.equal(j.title, "Fix the thing");
    assert.equal(j.issueUrl, "https://github.com/o/r/issues/5");
    assert.equal(j.prUrl, "https://github.com/o/r/pull/12");
    assert.equal(j.costUsd, 1);
    assert.equal(totals.costUsd, 1);
    assert.equal(j.waiting?.kind, "needs-human");
    assert.equal(j.running, false);
    assert.equal(j.rounds[0]!.gate.state, "PASS"); // reviewers spoke in round 1
    assert.deepEqual(j.rounds[0]!.reviewers.map((c) => [c.label, c.state]).sort(), [["spec", "CHANGES"], ["standards", "PASS"]], "a finished round waits for nobody");
    assert.equal(j.rounds[1]!.gate.state, "PASS");
    assert.deepEqual(j.rounds[1]!.reviewers.map((c) => [c.label, c.state]).sort(), [["security", "pending"], ["spec", "PASS"], ["standards", "pending"]]);
  });

  it("flags needs-info, pulses a running stage, and falls back to a plain title", () => {
    const root = sandbox();
    save(root, job(1, { stage: "needs-info" }));
    save(root, job(2, { stage: "build" }));
    const { jobs, totals } = readBoard(root, null, null);
    const byIssue = (n: number) => jobs.find((j) => j.issue === n)!;
    assert.equal(byIssue(1).waiting?.kind, "needs-info");
    assert.equal(byIssue(2).running, true);
    assert.equal(byIssue(2).title, "Issue #2");
    assert.equal(byIssue(2).issueUrl, null);
    assert.equal(totals.running, 1);
  });

  it("names a file that fails the schema, or has an unknown stage, and still renders the rest", () => {
    const root = sandbox();
    save(root, job(1));
    put(root, 2, "job.json", "{ not json");
    put(root, 3, "job.json", JSON.stringify({ ...job(3), stage: "teleporting" }));
    put(root, 4, "job.json", JSON.stringify({ ...job(4), issue: "four" }));
    fs.mkdirSync(folder(root, 9), { recursive: true }); // a job being created: no job.json yet
    const { jobs, problems } = readBoard(root, config, null);
    assert.deepEqual(jobs.map((j) => j.issue), [1]);
    assert.deepEqual(problems.map((p) => p.file), ["factory/jobs/issue-2/job.json", "factory/jobs/issue-3/job.json", "factory/jobs/issue-4/job.json"]);
    assert.match(problems[0]!.message, /not valid JSON/);
    assert.match(problems[1]!.message, /unknown stage "teleporting"/);
    assert.match(problems[2]!.message, /issue/);
  });

  it("shows routed reviewers as pending while the gate runs, and a banner for an unreadable job.json", () => {
    const root = sandbox();
    save(root, job(1, { stage: "gate", risk: "low" }));
    fs.mkdirSync(path.join(folder(root, 2), "job.json"), { recursive: true }); // a directory where the file should be
    const { jobs, problems } = readBoard(root, config, null);
    const r = jobs[0]!.rounds[0]!;
    assert.equal(r.gate.state, "pending");
    assert.deepEqual(r.reviewers.map((c) => c.state), ["pending", "pending"]);
    assert.match(problems[0]!.message, /cannot be read/);
  });

  it("tells a needs-human card to use /factory and shows why the job is parked", () => {
    const root = sandbox();
    const base = job(7, { stage: "needs-human", pr: 58 });
    save(root, { ...base, history: [...base.history, { stage: "needs-human", at: at.toISOString(), by: "merge", reason: "GitHub refused the merge of PR #58 <b>x</b>" }] });
    const w = readBoard(root, config, null).jobs[0]!.waiting!;
    assert.match(w.next, /\/factory <your words>/);
    assert.doesNotMatch(w.next, /comment/);
    assert.equal(w.reason, "GitHub refused the merge of PR #58 <b>x</b>"); // raw here; the page escapes it
    save(root, { ...base, issue: 9, history: [{ stage: "build", at: at.toISOString(), by: "x", reason: "old" }, { stage: "needs-human", at: at.toISOString(), by: "x" }] });
    assert.equal(readBoard(root, config, null).jobs.find((j) => j.issue === 9)!.waiting!.reason, null); // a stale reason is not shown
    save(root, job(8, { stage: "needs-human" }));
    assert.equal(readBoard(root, config, null).jobs.find((j) => j.issue === 8)!.waiting!.reason, null);
    save(root, { ...base, history: [...base.history, { stage: "needs-human", at: at.toISOString(), by: "x", reason: "y".repeat(500) }] });
    assert.equal(readBoard(root, config, null).jobs.find((j) => j.issue === 7)!.waiting!.reason!.length, 200);
  });

  it("marks a verdict on each file the job names, taken from job.json alone", () => {
    const root = sandbox();
    save(root, job(5, {
      stage: "needs-human", round: 2,
      gate: { round: 2, phase: "pre-review", passed: true, at: at.toISOString(), protectedViolations: [], results: [] },
      verdicts: [verdict("reviewer-spec", 1, "CHANGES"), verdict("reviewer-spec", 2, "APPROVE"), verdict("approver", 2, "ESCALATE")],
    }));
    const { tones } = readBoard(root, config, null).jobs[0]!;
    assert.deepEqual(tones, {
      "round-1-gate.md": "PASS", "round-2-gate.md": "PASS",
      "round-1/review-spec.md": "CHANGES", "round-2/review-spec.md": "PASS", "round-2/decision.md": "FAIL",
    });
  });

  it("marks a failed pre-merge gate on its own report, not on the pre-review one that passed", () => {
    const root = sandbox();
    save(root, job(5, {
      stage: "needs-human",
      gate: { round: 1, phase: "pre-merge", passed: false, at: at.toISOString(), protectedViolations: [], results: [] },
      verdicts: [verdict("reviewer-spec", 1, "APPROVE")],
    }));
    const { tones } = readBoard(root, config, null).jobs[0]!;
    assert.deepEqual(tones, { "round-1-gate.md": "PASS", "round-1-gate-pre-merge.md": "FAIL", "round-1/review-spec.md": "PASS" });
  });

  it("says how a finished job ended, so a rejected one differs from a merged one", () => {
    const root = sandbox();
    save(root, job(1, { stage: "rejected" }));
    save(root, job(2, { stage: "merged" }));
    save(root, job(3, { stage: "build" }));
    const by = (n: number) => readBoard(root, config, null).jobs.find((j) => j.issue === n)!;
    assert.deepEqual([by(1).outcome, by(2).outcome, by(3).outcome], ["rejected", "merged", null]);
  });

  it("shows the same time worked as `job summary`, and stops it while a job is parked", () => {
    const root = sandbox();
    const parked = job(4, { stage: "needs-human", timings: { startedAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T02:05:00.000Z", finishedAt: null } });
    save(root, parked);
    const view = readBoard(root, config, null).jobs[0]!;
    assert.equal(view.elapsed, "2h 5m");
    assert.match(summaryTable([parked]).split("\n")[1]!, /\s2h 5m$/);
  });

  it("names the tier each column's role runs on, from config.json", () => {
    const root = sandbox();
    assert.deepEqual(readBoard(root, config, null).tiers, config.models);
    assert.equal(readBoard(root, null, null).tiers, null);
  });

  it("lifts older job versions through the spine", () => {
    const root = sandbox();
    const { surfaces: _, routes: __, ...rest } = job(6);
    put(root, 6, "job.json", JSON.stringify({ ...rest, surface: "docs", schemaVersion: 3 }));
    assert.deepEqual(readBoard(root, config, null).jobs.map((j) => j.surfaces), [["docs"]]);
  });

  it("shows the reviewers each round recorded, one the diff added included, and all the surfaces", () => {
    const root = sandbox();
    save(root, job(8, {
      stage: "review", risk: "high", round: 2, surfaces: ["ui", "security"],
      routes: [
        { round: 1, reviewers: ["reviewer-spec"], fromDiff: [] },
        { round: 2, reviewers: ["reviewer-spec", "reviewer-security"], fromDiff: ["security"] },
      ],
      verdicts: [verdict("reviewer-spec", 1, "CHANGES"), verdict("reviewer-spec", 2, "APPROVE")],
      gate: { round: 2, phase: "pre-review", passed: true, at: at.toISOString(), protectedViolations: [], results: [] },
    }));
    for (const c of [config, null]) {
      const view = readBoard(root, c, null).jobs[0]!;
      assert.deepEqual(view.surfaces, ["ui", "security"]);
      assert.deepEqual(view.rounds.map((r) => r.reviewers), [
        [{ label: "spec", state: "CHANGES" }],
        [{ label: "spec", state: "PASS" }, { label: "security", state: "pending" }],
      ]);
    }
  });

  it("has no jobs folder, and no jobs, without failing", () => {
    const root = tempDir("dash-");
    assert.deepEqual(readBoard(root, config, null).jobs, []);
  });
});

describe("the job folder fence", () => {
  const root = sandbox();
  save(root, job(1));
  save(root, job(2));
  put(root, 1, "round-1/review.md", "ok");
  put(root, 2, "secret.md", "other job");
  fs.writeFileSync(path.join(root, "factory/config.json"), "{}");

  it("reads a file inside, nested too", () => {
    assert.equal(readJobFile(jobFolder(root, "issue-1"), "round-1/review.md"), "ok");
    assert.deepEqual(listFiles(jobFolder(root, "issue-1")).map((f) => f.path), ["job.json", "round-1/review.md"]);
  });

  for (const bad of ["../issue-2/secret.md", "../../config.json", "round-1/../../issue-2/secret.md", "..", ".", "/etc/passwd", "C:/Windows/win.ini", "..\\issue-2\\secret.md", "a\0b", "", "round-1//review.md", "round-1/"]) {
    it(`refuses ${JSON.stringify(bad)}`, () => {
      assert.throws(() => readJobFile(jobFolder(root, "issue-1"), bad), (e) => e instanceof Refused && e.status >= 400 && e.status < 500);
    });
  }

  for (const id of ["..", ".", "../..", "issue-1/..", "a/b", "a\\b", "", "%2e%2e"]) {
    it(`refuses the job id ${JSON.stringify(id)}`, () => {
      assert.throws(() => jobFolder(root, id), Refused);
    });
  }

  it("refuses a link that points out of the folder", (t) => {
    const outside = path.join(root, "factory/config.json");
    try { fs.symlinkSync(outside, path.join(folder(root, 1), "link.md")); } catch { return t.skip("cannot create symlinks here"); }
    assert.throws(() => readJobFile(jobFolder(root, "issue-1"), "link.md"), Refused);
    assert.ok(!listFiles(jobFolder(root, "issue-1")).some((f) => f.path === "link.md"));
  });
});

// ---- the server ---------------------------------------------------------------

interface Stream { next(event: string, within?: number): Promise<any>; close(): void }

function sse(port: number): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const queue: { event: string; data: any }[] = [];
    const waiters: (() => void)[] = [];
    let buf = "";
    const req = http.get({ host: "127.0.0.1", port, path: "/events" }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (event && data) queue.push({ event, data: JSON.parse(data) });
        }
        waiters.splice(0).forEach((w) => w());
      });
      resolve({
        async next(event, within = 3000) {
          const deadline = Date.now() + within;
          for (;;) {
            const k = queue.findIndex((q) => q.event === event);
            if (k >= 0) return queue.splice(k, 1)[0]!.data;
            const left = deadline - Date.now();
            if (left <= 0) throw new Error(`no "${event}" event within ${within}ms`);
            await new Promise<void>((w) => { waiters.push(w); setTimeout(w, left); });
          }
        },
        close: () => req.destroy(),
      });
    });
    req.on("error", reject);
  });
}

function request(port: number, opts: http.RequestOptions & { body?: string }): Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, ...opts }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode!, text, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

describe("the dashboard server", () => {
  const open: (Dashboard | Stream)[] = [];
  afterEach(async () => {
    for (const o of open.splice(0)) await ("close" in o ? o.close() : undefined);
  });
  const start = async (root: string) => {
    const d = await startDashboard({ root, config, repo: "o/r", port: 0 });
    open.push(d);
    return d;
  };
  const listen = async (port: number) => {
    const s = await sse(port);
    open.unshift(s);
    return s;
  };

  it("serves the page and prints a localhost url", async () => {
    const d = await start(sandbox());
    assert.match(d.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const res = await request(d.port, { path: "/" });
    assert.equal(res.status, 200);
    assert.match(res.headers["content-type"]!, /text\/html/);
    assert.match(res.text, /new EventSource\('\/events'\)/);
    assert.ok(!/setInterval\([^)]*fetch|setTimeout\([^)]*fetch/.test(res.text), "the page does not poll");
  });

  it("pushes a changed job, a new job and a removed job, with no request from the page", async () => {
    const root = sandbox();
    save(root, job(1));
    const d = await start(root);
    const stream = await listen(d.port);

    const first = await stream.next("board");
    assert.deepEqual(first.jobs.map((j: any) => [j.issue, j.stage]), [[1, "queued"]]);

    save(root, { ...job(1), stage: "intake" });
    let b = await stream.next("board");
    assert.equal(b.jobs[0].stage, "intake");
    assert.equal(b.totals.running, 1);

    save(root, job(2));
    b = await stream.next("board");
    assert.deepEqual(b.jobs.map((j: any) => j.issue).sort(), [1, 2]);

    fs.rmSync(folder(root, 1), { recursive: true });
    b = await stream.next("board");
    assert.deepEqual(b.jobs.map((j: any) => j.issue), [2]);
  });

  it("pushes a banner for a broken job file, and the others stay", async () => {
    const root = sandbox();
    save(root, job(1));
    const d = await start(root);
    const stream = await listen(d.port);
    await stream.next("board");
    put(root, 2, "job.json", JSON.stringify({ ...job(2), stage: "nowhere" }));
    const b = await stream.next("board");
    assert.equal(b.jobs.length, 1);
    assert.match(b.problems[0].file, /issue-2\/job\.json/);
  });

  it("tells the page when a file in a job folder changes, even if the board does not", async () => {
    const root = sandbox();
    save(root, job(1));
    const d = await start(root);
    const stream = await listen(d.port);
    await stream.next("board");
    put(root, 1, "round-1/review.md", "## Summary\n- x\n");
    const f = await stream.next("files");
    assert.ok(f.ids.includes("issue-1") || f.all);
  });

  it("picks up the jobs folder when it is made after the server starts", async () => {
    const root = tempDir("dash-");
    fs.mkdirSync(path.join(root, "factory"));
    const d = await start(root);
    const stream = await listen(d.port);
    assert.equal((await stream.next("board")).jobs.length, 0);
    save(root, job(3));
    assert.equal((await stream.next("board")).jobs.length, 1);
  });

  it("renders a file to escaped HTML, Summary first", async () => {
    const root = sandbox();
    save(root, job(1));
    put(root, 1, "issue.md", "# t\n\n## Summary\n- <script>alert(1)</script>\n\nrest\n");
    const d = await start(root);
    const res = await request(d.port, { path: "/api/jobs/issue-1/file?path=issue.md" });
    assert.equal(res.status, 200);
    const doc = JSON.parse(res.text);
    assert.match(doc.summaryHtml, /&lt;script&gt;/);
    assert.ok(!/<script/.test(res.text.replace(/\\u003c/g, "<")), "no raw <script> in any field");
    const list = JSON.parse((await request(d.port, { path: "/api/jobs/issue-1/files" })).text);
    assert.deepEqual(list.files.map((f: any) => f.path), ["issue.md", "job.json"]);
  });

  it("refuses a path outside the job folder, over the wire", async () => {
    const root = sandbox();
    save(root, job(1));
    save(root, job(2));
    put(root, 2, "secret.md", "nope");
    fs.writeFileSync(path.join(root, "factory/config.json"), "{}");
    const d = await start(root);
    for (const p of [
      "/api/jobs/issue-1/file?path=../issue-2/secret.md",
      "/api/jobs/issue-1/file?path=..%2Fissue-2%2Fsecret.md",
      "/api/jobs/issue-1/file?path=..%2F..%2Fconfig.json",
      "/api/jobs/issue-1/file?path=%2Fetc%2Fpasswd",
      "/api/jobs/issue-1/file?path=..%5Cissue-2%5Csecret.md",
      "/api/jobs/..%2Fissue-2/file?path=secret.md",
      "/api/jobs/%2e%2e/files",
      "/api/jobs/issue-1/file",
    ]) {
      const res = await request(d.port, { path: p });
      assert.ok(res.status >= 400 && res.status < 500, `${p} -> ${res.status}`);
      assert.ok(!res.text.includes("nope"), p);
    }
  });

  it("refuses non-local hosts and any method that writes", async () => {
    const d = await start(sandbox());
    assert.equal((await request(d.port, { path: "/", headers: { host: "evil.example" } })).status, 403);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      assert.equal((await request(d.port, { path: "/api/jobs/issue-1/file?path=job.json", method, body: "x" })).status, 405, method);
    }
  });

  it("opens no job file for writing", async () => {
    const root = sandbox();
    save(root, job(1, { stage: "needs-human" }));
    put(root, 1, "issue.md", "# t\n\n## Summary\n- a\n");
    // Spy on every fs entry point that can write or change a file, then use the whole surface.
    const names = ["writeFileSync", "appendFileSync", "createWriteStream", "renameSync", "rmSync", "unlinkSync", "mkdirSync", "copyFileSync", "truncateSync", "linkSync", "symlinkSync", "rmdirSync", "writeSync"] as const;
    const writes: string[] = [];
    const real: Record<string, unknown> = {};
    for (const n of names) {
      real[n] = (fs as any)[n];
      (fs as any)[n] = (...args: unknown[]) => { writes.push(`${n} ${String(args[0])}`); return (real[n] as any)(...args); };
    }
    const realOpen = fs.openSync;
    (fs as any).openSync = (p: fs.PathLike, flags: any, ...rest: unknown[]) => {
      if (flags !== undefined && flags !== "r" && flags !== fs.constants.O_RDONLY) writes.push(`openSync ${String(p)} ${String(flags)}`);
      return (realOpen as any)(p, flags, ...rest);
    };
    try {
      const d = await start(root);
      const stream = await listen(d.port);
      await stream.next("board");
      for (const p of ["/", "/api/jobs/issue-1/files", "/api/jobs/issue-1/file?path=issue.md", "/api/jobs/issue-1/file?path=job.json", "/api/jobs/issue-1/file?path=../x"]) await request(d.port, { path: p });
    } finally {
      for (const n of names) (fs as any)[n] = real[n];
      (fs as any).openSync = realOpen;
    }
    assert.deepEqual(writes, []);
  });

  it("has no code that writes in the dashboard or its launcher", () => {
    const files = [...fs.readdirSync(path.join(template, "factory/dashboard")).filter((f) => f.endsWith(".ts")).map((f) => path.join(template, "factory/dashboard", f)), path.join(template, "factory/bin/dashboard.ts")];
    assert.ok(files.length >= 5);
    for (const f of files) {
      const code = fs.readFileSync(f, "utf8").split("\n").filter((l) => !l.trimStart().startsWith("//")).join("\n");
      assert.ok(!/writeFile|appendFile|createWriteStream|renameSync|rmSync|unlinkSync|mkdirSync|copyFile|truncate|writeJob|createJob|bin\/job|spawn|(?<![.\w])execFile\(|(?<![.\w])exec\(/.test(code.replace(/execFileSync\("git"/g, "")), f);
    }
  });
});
