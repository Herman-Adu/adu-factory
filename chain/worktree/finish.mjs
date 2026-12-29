// The finish-work station as code: land an open PR and tear its worktree down. All I/O comes in
// through `env`, so every refusal is unit-testable; scripts/worktree.mjs supplies the real one.
//
// The rules: refuse on anything unreadable or unknown, never merge on a guess, never force. Every
// wait has a deadline. A refusal is a `Stop`: what is wrong, and what to run next.

import { branchPr, failure, finishedPr, isNoDiff, issueBranch, NO_DIFF_LABEL } from "./lib.mjs";
import { verdictTag } from "./gate.mjs";

export const POLL_MS = 30_000;
/** How long each wait may last. `checks` is the default: `checksTimeoutMinutes` in worktree.config.json replaces it. */
export const LIMITS = { checks: 20 * 60_000, review: 15 * 60_000, listed: 5 * 60_000, draftSkip: 2 * 60_000, ready: 60_000, headMove: 2 * 60_000, deploy: 5 * 60_000 };

export class Stop extends Error {
  /** @param {string} message what is wrong  @param {string} [next] what to run next */
  constructor(message, next) {
    super(message);
    this.next = next;
  }
}

/** What to do with a ticket that has nothing to land: `usual`, unless it is labelled `no-diff`. An unreadable label is `usual`: the rung block says it could not be read. */
function nothingToLand(env, issue, usual, tree) {
  let ticket;
  try {
    ticket = env.api([`repos/{owner}/{repo}/issues/${issue}`]);
  } catch {
    return usual;
  }
  if (!isNoDiff(ticket)) return usual;
  if (tree) return `#${issue} is labelled \`${NO_DIFF_LABEL}\` and gets no PR: take the label off if ${tree.branch} is wanted, else remove ${tree.path} by hand`;
  if (ticket.state === "closed") return `nothing: #${issue} is labelled \`${NO_DIFF_LABEL}\` and closed, so it is done`;
  return `#${issue} is labelled \`${NO_DIFF_LABEL}\`: once its result is on the issue, close it with the command in the rung block`;
}

const short = (sha) => String(sha).slice(0, 7);

/**
 * Poll `probe` until it is done, every POLL_MS, for at most `limit` ms. The probe returns
 * `{ done: true, value }` or `{ done: false, note }`, and may throw a `Stop` to end the wait. Any
 * other throw is a transient read failure: noted, polled again, reported if the deadline passes.
 */
async function waitFor(env, limit, probe) {
  const deadline = env.now() + limit;
  let note = "no answer yet";
  for (;;) {
    env.bound?.(deadline); // subprocesses in the probe may not outlive the wait
    try {
      const r = await probe();
      // An answer that arrives after the deadline is not accepted: the wait is over.
      if (r.done && env.now() <= deadline) return { done: true, value: r.value };
      note = r.done ? "the answer came after the deadline" : r.note;
    } catch (e) {
      if (e instanceof Stop) throw e;
      note = `could not read: ${failure(e)}`;
    } finally {
      env.bound?.(null);
    }
    if (env.now() + POLL_MS > deadline) return { done: false, note };
    await env.sleep(POLL_MS);
  }
}

/**
 * @param {string} issue the issue number
 * @param {object} env
 * @param {{ waiver?: { reason: string, sha: string } }} [opts] an owner's review waiver, valid for its sha only
 * @returns {Promise<void>} resolves when the PR is merged and torn down; throws `Stop` when it refuses
 */
export async function finish(issue, env, { waiver } = {}) {
  const { log, base } = env;
  const again = `node scripts/worktree.mjs finish ${issue}`;
  const step = (name, detail) => log(`ok    ${name.padEnd(9)} ${detail}`);

  // 1. Standing in the thing teardown removes, or about to pull the wrong branch.
  if (env.inLinkedWorktree()) {
    throw new Stop(`cwd ${env.cwd} is a linked worktree, and teardown would remove it`, `from the main checkout (${env.root}): ${again}`);
  }
  const now = env.currentBranch();
  if (now !== base) {
    throw new Stop(`the main checkout is on ${now || "a detached HEAD"}, not ${base}, and the last step pulls it`, `git checkout ${base}, then ${again}`);
  }
  step("checkout", `main checkout on ${base}`);

  // 2. Resolve the PR and branch.
  const trees = env.trees().filter((t) => t.branch && issueBranch(issue).test(t.branch));
  if (trees.length > 1) throw new Stop(`issue #${issue} has ${trees.length} worktrees (${trees.map((t) => t.branch).join(", ")})`, "remove the ones that are not this PR's, then re-run");
  const tree = trees[0];
  let listed;
  if (tree) {
    const prs = env.api([`repos/{owner}/{repo}/pulls?head={owner}:${tree.branch}&state=all`]);
    listed = branchPr(prs);
    if (!listed) {
      if (prs.length) throw new Stop(`PR #${prs[0].number} for ${tree.branch} is closed without merging`, `reopen it on GitHub and re-run, or remove ${tree.path} by hand if the work is abandoned`);
      throw new Stop(`${tree.branch} has no PR`, nothingToLand(env, issue, `/make-pr from ${tree.path}`, tree));
    }
  } else {
    // A re-run after a partial teardown: no worktree, so the merged PR is the only record.
    const prs = env.pages("repos/{owner}/{repo}/pulls?state=all&per_page=100");
    const mine = prs.filter((p) => issueBranch(issue).test(p.head?.ref ?? "") && p.head.repo?.full_name === p.base?.repo?.full_name);
    const open = mine.find((p) => p.state === "open");
    if (open) throw new Stop(`PR #${open.number} is open but its worktree is gone, so there is nothing to check it against`, `reattach the branch: git worktree add <path> ${open.head.ref} (if the local branch is absent: git fetch origin ${open.head.ref}, then git worktree add --track -b ${open.head.ref} <path> origin/${open.head.ref}), then ${again}`);
    listed = finishedPr(prs, issue);
    if (!listed) throw new Stop(`issue #${issue} has no worktree and no merged PR`, nothingToLand(env, issue, "nothing to finish; check the issue number"));
  }
  const pr = env.api([`repos/{owner}/{repo}/pulls/${listed.number}`]);
  const branch = pr.head.ref;
  let sha = pr.head.sha;
  const merged = Boolean(pr.merged || pr.merged_at);
  if (!merged && pr.state !== "open") {
    throw new Stop(`PR #${pr.number} is closed without merging`, `reopen it on GitHub and re-run, or remove the worktree by hand if the work is abandoned`);
  }
  if (pr.base?.ref !== base) {
    throw new Stop(`PR #${pr.number} targets ${pr.base?.ref ?? "no readable base"}, not ${base}, and finish merges into ${base}`, `retarget the PR to ${base} (or close it and open one that does), then ${again}`);
  }
  step("resolve", `PR #${pr.number} ${branch} (${merged ? "merged" : pr.draft ? "draft" : "ready"})`);

  if (merged) {
    // The merge deleted the remote branch, so nothing is pulled: later work here would be lost.
    if (tree) {
      if (env.dirty(tree.path)) throw new Stop(`${tree.path} has uncommitted or untracked files; PR #${pr.number} is already merged`, `commit or remove them, then ${again}`);
      const head = env.head(tree.path);
      if (head !== sha) throw new Stop(`${tree.path} is at ${short(head)}, not the merged head ${short(sha)}: later work lives there`, "keep it on a new branch, then re-run");
    } else {
      const tip = env.branchTip(branch);
      if (tip && tip !== sha) throw new Stop(`local ${branch} is at ${short(tip)}, not the merged head ${short(sha)}: later work lives there`, "keep it on a new branch, then re-run");
    }
    step("merge", `already merged (${short(pr.merge_commit_sha ?? sha)}), skipping to teardown`);
    return teardown(env, { issue, branch, tree, pr, mergeSha: pr.merge_commit_sha, cleared: sha });
  }

  // What to run after a fix: push and re-run, by way of /resolve-review-suggestions only when a thread is open.
  // Threads that cannot be read never replace the refusal being raised: the hint says so instead.
  // A new head can need its review again; say so now, not after a CI run.
  const headGate = env.review === "local" ? " (a new head needs its own review on record, or an owner waiver: docs/agents/copilot-review.md)" : " (a new head needs a Copilot review or an owner waiver, unless only review-fix commits or base merges follow a reviewed one: docs/agents/copilot-review.md)";
  const resolveThreads = `/resolve-review-suggestions ${pr.number}`;
  const afterPush = (fix) => {
    let station;
    try {
      station = env.openThreads(pr.number) > 0 ? `, ${resolveThreads}` : "";
    } catch {
      station = `, ${resolveThreads} if a review thread is open (they could not be read)`;
    }
    return `${fix}${headGate}${station}, then ${again}`;
  };

  // 3. Refuse, cheaply, before a CI run starts: the worktree holds nothing the PR lacks and no thread is open.
  if (env.dirty(tree.path)) throw new Stop(`${tree.path} has uncommitted or untracked files`, afterPush("commit and push them"));
  try {
    env.pull(tree.path);
  } catch (e) {
    throw new Stop(`could not fast-forward ${tree.path}: ${failure(e)}`, `bring ${branch} in line with the PR, then ${again}`);
  }
  const local = env.head(tree.path);
  if (local !== sha) throw new Stop(`${tree.path} is at ${short(local)} but the PR head is ${short(sha)}: unpushed or diverged commits`, afterPush("push or discard them"));
  const threadsOpen = (when) => {
    let open;
    try {
      open = env.openThreads(pr.number);
    } catch (e) {
      throw new Stop(`could not read the review threads (${failure(e)})`, `${again} from a session that can use GraphQL`);
    }
    if (open > 0) throw new Stop(`${open} unresolved review thread${open === 1 ? "" : "s"}${when}`, resolveThreads);
  };
  threadsOpen("");
  step("local", `clean, at PR head ${short(sha)}, no open threads`);

  // In local mode no review is on its way, so a head without one is refused while the PR is still a draft.
  const recordReview = () => `in ${tree.path}: /code-review and any review skill CLAUDE.md names, then node scripts/worktree.mjs reviewed ${sha}; then from the main checkout (${env.root}): ${again}. Only the owner may waive it, there: ${again} --waive-review "<reason>" --head ${sha}`;
  const requireLocalReview = () => {
    if (env.review !== "local") return;
    const v = env.localReview(tree.path, sha, waiver);
    if (!v.ok) throw new Stop(v.reason, v.unrecorded ? recordReview() : again);
  };
  requireLocalReview();

  // 4a. A branch behind the base is brought up to date before the draft is marked ready, so only one run starts.
  let updated = false;
  if (env.behindBy(base, sha) > 0) {
    env.updateBranch(pr.number);
    const moved = await waitFor(env, LIMITS.headMove, () => {
      const head = env.api([`repos/{owner}/{repo}/pulls/${pr.number}`]).head.sha;
      return head !== sha ? { done: true, value: head } : { done: false, note: "head has not moved" };
    });
    if (!moved.done) throw new Stop(`asked GitHub to update ${branch} but the head did not move (${moved.note})`, `${again}`);
    sha = moved.value;
    try {
      env.pull(tree.path);
    } catch (e) {
      throw new Stop(`could not fast-forward ${tree.path} to the updated head: ${failure(e)}`, again);
    }
    const now = env.head(tree.path);
    if (now !== sha) throw new Stop(`${tree.path} is at ${short(now)} after the update, not the updated head ${short(sha)}: it may track another upstream`, `bring ${branch} in line with the PR, then ${again}`);
    updated = true;
    step("update", `${branch} was behind ${base}; now ${short(sha)}`);
    requireLocalReview(); // a clean merge of the base keeps the record; a waiver was for the old head only
  }

  // 4b. Ready, then wait for the run that starts. A draft run that appears late would cancel the real one.
  if (updated && pr.draft) {
    const listed = await waitFor(env, LIMITS.draftSkip, () => {
      const missing = env.unreported(sha);
      return missing.length === 0 ? { done: true } : { done: false, note: `no run of ${missing.join(", ")}` };
    });
    // Marking ready before the draft's own run appears lets that late run cancel the real one.
    if (!listed.done) throw new Stop(`the draft run for ${short(sha)} did not appear within ${LIMITS.draftSkip / 60_000} minutes (${listed.note})`, again);
  }
  if (pr.draft) {
    try {
      env.markReady(pr.node_id);
    } catch (e) {
      throw new Stop(`could not mark PR #${pr.number} ready (${failure(e)})`, `press Ready for review on the PR page, then ${again}`);
    }
    const ready = await waitFor(env, LIMITS.ready, () => (env.api([`repos/{owner}/{repo}/pulls/${pr.number}`]).draft ? { done: false, note: "still a draft" } : { done: true }));
    if (!ready.done) throw new Stop(`PR #${pr.number} still reads as a draft after marking it ready`, again);
  }
  const checksMs = env.checksMs ?? LIMITS.checks;
  const readChecks = env.checksReader({ pr: pr.number, fromDraft: pr.draft });
  const ran = await waitFor(env, checksMs, () => {
    const v = readChecks(sha);
    if (v.state === "fail" || v.state === "cancelled") throw new Stop(`${v.reason} on ${short(sha)}: a red check is a verdict`, afterPush(`fix it in ${tree.path}, push`));
    return v.state === "ok" ? { done: true, value: v.reason } : { done: false, note: v.reason };
  });
  if (!ran.done) {
    throw new Stop(`checks not green on ${short(sha)} after ${checksMs / 60_000} minutes (${ran.note})`, again);
  }
  step("checks", `${ran.value}, on ${short(sha)}`);

  // 5. Gate: this head is reviewed (by Copilot, or on record in local mode), and no thread opened while the checks ran.
  let waived = false;
  const gateStart = env.now();
  const reviewed = await waitFor(env, LIMITS.review, () => {
    // The waiver's sha is the expected head: a later push is refused on every acceptance path, not only the waiver's.
    const v = env.gate(pr.number, waiver?.sha ?? sha, waiver);
    if (v.ok) return { done: true, value: v };
    if (v.unrecorded) throw new Stop(v.reason, recordReview());
    if (v.moved || v.waiverRefused) throw new Stop(v.reason, again);
    // A failed run is a verdict: stop now. A missing run may not be listed yet in the first minutes after a push: keep polling, then stop.
    if (v.requested === false && (v.failed || env.now() - gateStart >= LIMITS.listed)) {
      throw new Stop(v.reason, `ask the owner to re-request Copilot from the PR's Reviewers control (the API adds nobody), then ${again}`);
    }
    return { done: false, note: v.reason };
  });
  // Local mode waits for nobody: only a failed read, or a PR comment that could not be posted, gets here.
  if (!reviewed.done && env.review === "local") throw new Stop(`the review gate for ${short(sha)} did not complete in ${LIMITS.review / 60_000} minutes (${reviewed.note})`, again);
  if (!reviewed.done) throw new Stop(`no Copilot review of ${short(sha)} after ${LIMITS.review / 60_000} minutes (${reviewed.note})`, `the owner decides whether to merge without it; otherwise ${again}`);
  waived = Boolean(reviewed.value.waived);
  // The repo's own command can take minutes, so it is asked before the last look at the threads. All it said is shown, not one line.
  let method;
  try {
    method = await env.mergeMethod(sha);
  } catch (e) {
    throw new Stop(`could not tell how to merge PR #${pr.number}, so it was not merged: ${String(e.stderr || e.message).trim()}`, `fix that, then ${again}`);
  }
  threadsOpen(" (one landed while the checks ran)");
  const via = verdictTag(reviewed.value);
  step("gate", `${reviewed.value.reason}${via}`);

  // 6. Merge, pinned to the cleared head: GitHub refuses if it moved. The title is read now: the owner may
  // have corrected a rejected one while the checks ran, and the commit on the base must carry the corrected title.
  let mergeSha;
  try {
    const title = env.api([`repos/{owner}/{repo}/pulls/${pr.number}`]).title;
    mergeSha = env.merge(pr.number, title, sha, method);
  } catch (e) {
    throw new Stop(`GitHub refused the merge (${failure(e)})`, `if ${base} moved, ${again} brings the branch up to date and tries again${method === "merge" ? `; if GitHub does not allow merge commits, allow merge commits in the repo settings and in the rules on ${base} first (linear history refuses them)` : ""}`);
  }
  step("merge", `${method === "merge" ? "merged" : "squashed"} as ${short(mergeSha)}`);

  return teardown(env, { issue, branch, tree, pr, mergeSha, cleared: sha });
}

/** Steps 7 and 8: remove the worktree and branch, sync the base and its dependencies, report. */
async function teardown(env, { issue, branch, tree, pr, mergeSha, cleared }) {
  const { log, base } = env;
  const again = `node scripts/worktree.mjs finish ${issue}`;
  const step = (name, detail) => log(`ok    ${name.padEnd(9)} ${detail}`);

  // Work committed locally after the cleared head is not in the merge: never remove or advise deleting it.
  const keep = (tip) => new Stop(`local ${branch} is at ${short(tip)}, not the merged head ${short(cleared)}: later work lives there`, "keep it on a new branch, then re-run");
  const before = env.branchTip(branch);
  if (before && before !== cleared) throw keep(before);
  const t = await env.teardown(branch);
  if (!t.ok) throw new Stop(`teardown stopped: ${t.reason}`, `fix that, then ${again} (the PR is already merged)`);
  for (const w of t.warnings ?? []) log(`warn  ${"teardown".padEnd(9)} ${w}`);
  const left = env.branchTip(branch);
  if (left && left !== cleared) throw keep(left);
  if (left) {
    // A squash merge can make `git branch -d` refuse a branch that is fully merged. Never forced.
    throw new Stop(`kept local ${branch}: ${t.reason || "git branch -d refused it"}. PR #${pr.number} is merged as ${short(mergeSha ?? pr.head.sha)}, so it is safe to delete`, `git branch -D ${branch}   (your call: this command forces)`);
  }
  step("teardown", tree ? `removed ${tree.path}, deleted ${branch}` : `deleted ${branch}`);

  try {
    env.sync();
  } catch (e) {
    throw new Stop(`merged and torn down, but ${base} did not sync (${failure(e)})`, `fix that, then ${again}: it pulls, and installs if the lockfile changed`);
  }
  let remote = "";
  try {
    if (!env.remoteBranchGone(branch)) remote = `; remote ${branch} is still present`;
  } catch (e) {
    remote = `; could not read whether remote ${branch} is gone (${failure(e)})`; // the PR is landed, so this is a note
  }
  step("sync", `${base} fast-forwarded${remote}`);

  // The PR is landed whatever the install does, so a failure is a warning, never a refusal.
  const installed = env.install();
  if (installed?.ok) step("install", installed.detail);
  else if (installed) log(`warn  ${"install".padEnd(9)} ${installed.detail}. The PR is merged; fix that, then ${again}`);

  const sha = mergeSha ?? pr.merge_commit_sha;
  if (sha) {
    const status = await waitFor(env, LIMITS.deploy, () => {
      const s = env.deployStatus(sha);
      return s.total === 0 || s.state !== "pending" ? { done: true, value: s } : { done: false, note: "pending" };
    });
    if (!status.done && status.note.startsWith("could not read")) throw new Stop(`merged and torn down, but the deploy status stayed unreadable (${status.note})`, `check the deployment of ${short(sha)} by hand`);
    const d = status.done ? status.value : { total: 1, state: "pending" };
    step("deploy", d.total === 0 ? "no deploy status" : d.state);
  }
  for (const p of await env.ports()) step("port", p.free ? `${p.label} is free` : `${p.label} is held, left running: ${p.detail}`);

  // The PR is landed whatever this read does, so a failure here is a note, never a refusal.
  try {
    for (const line of env.next(issue)) log(line);
  } catch (e) {
    log(`next: could not read the next ticket (${failure(e)}); run: node scripts/worktree.mjs next`);
  }
}
