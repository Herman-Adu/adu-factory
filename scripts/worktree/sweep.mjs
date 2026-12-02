// Delete merged local branches *before* their remote-tracking refs are pruned.
//
// These repos squash-merge, so a branch tip is never an ancestor of main. `git branch -d` accepts
// such a branch only while its upstream ref still exists and matches. A blanket `fetch --prune`
// removes that ref for every branch the remote has deleted, which strands the others: `-d` then
// refuses and only `-D` (blocked on purpose) would delete them. So: `-d` first, prune second, and
// prune only the refs whose local branches are gone.

/** `git remote prune --dry-run <remote>` -> branch names, e.g. ["docs/10-x"]. */
export function parsePruneDryRun(text, remote) {
  const prefix = `${remote}/`;
  const names = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*\* \[would prune\] (.+?)\s*$/);
    if (m && m[1].startsWith(prefix)) names.push(m[1].slice(prefix.length));
  }
  return names;
}

const errText = (e) => String(e.stderr ?? e.message ?? e).trim().split("\n")[0];

/**
 * @param git    (args: string[]) => string, throws on failure, run in the main checkout
 * @param inUse  branch names checked out in any worktree: left alone
 * @param isMerged (remoteBranch, localTipSha) => boolean: a merged PR with that head exists
 * @returns { offline, deleted: string[], kept: {branch, reason}[], pruned: string[] }
 */
export function sweepStale({ git, remote, inUse, isMerged }) {
  const result = { offline: false, deleted: [], kept: [], pruned: [] };
  let stale;
  try {
    stale = parsePruneDryRun(git(["remote", "prune", "--dry-run", remote]), remote);
  } catch {
    // Offline or unreachable: do nothing, so no tracking ref is lost.
    result.offline = true;
    return result;
  }
  // A local branch depends on a stale ref by name or by its configured upstream. A renamed
  // branch keeps its old upstream, and `-d` judges it against that.
  const locals = git(["for-each-ref", "--format=%(refname:short)%09%(upstream:short)", "refs/heads"])
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [name, upstream = ""] = line.split("\t");
      return { name, upstream };
    });
  for (const branch of stale) {
    const ref = `${remote}/${branch}`;
    let blocked = false;
    for (const { name } of locals.filter((l) => l.name === branch || l.upstream === ref)) {
      if (inUse.has(name)) {
        result.kept.push({ branch: name, reason: "checked out in a worktree" });
        blocked = true;
        continue;
      }
      // `-d` alone is not proof: a branch closed unmerged, with its tip equal to its upstream,
      // passes it. Only a merged PR whose head is this tip clears a branch nobody asked about.
      let merged = false;
      try {
        merged = isMerged(branch, git(["rev-parse", `refs/heads/${name}`]));
      } catch {
        /* cannot verify: keep */
      }
      if (!merged) {
        result.kept.push({ branch: name, reason: "no merged PR with this tip found" });
        blocked = true;
        continue;
      }
      try {
        git(["branch", "-d", name]);
        result.deleted.push(name);
      } catch (e) {
        result.kept.push({ branch: name, reason: errText(e) });
        blocked = true;
      }
    }
    // Keep the tracking ref while any branch still depends on it: it is what lets a later run
    // delete that branch.
    if (blocked) continue;
    git(["update-ref", "-d", `refs/remotes/${ref}`]);
    result.pruned.push(branch);
  }
  return result;
}

/** Refresh the remote without pruning. `--no-prune` is explicit: `fetch.prune` or
 *  `remote.<name>.prune` in git config would otherwise prune the refs the sweep kept. */
export function fetchWithoutPruning({ git, remote }) {
  try {
    git(["fetch", "--no-prune", remote]);
  } catch {
    /* offline is fine */
  }
}
