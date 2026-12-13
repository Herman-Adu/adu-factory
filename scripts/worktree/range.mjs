// The git side of the fix-only rule: the first-parent commits and changed files from a reviewed
// commit to the head. Kept apart from worktree.mjs so tests can run it against real repositories.

/**
 * @param {object} io
 * @param {(args: string[]) => string} io.run        git, trimmed stdout; throws on a non-zero exit (error has `.status`).
 * @param {(commit: string, parents: string[]) => boolean} io.baseMerge  true for a clean update-branch merge.
 * @param {string} io.head                           the PR head sha.
 * @param {() => void} [io.fetchHead]                makes sure the head is present locally.
 * @returns {(reviewed: string) => ({ commits: {sha: string, subject: string, parents: string[], mergesOnlyBase: boolean}[], files: string[] } | null)}
 *   null when `reviewed` is not on the head's first-parent line; any git failure throws.
 */
export function makeRangeSince({ run, baseMerge, head, fetchHead = () => {} }) {
  return (reviewed) => {
    if (!/^[0-9a-f]{40}$/.test(reviewed)) return null;
    fetchHead();
    try {
      run(["merge-base", "--is-ancestor", reviewed, head]);
    } catch (e) {
      if (e?.status === 1) return null; // a rebase or force-push: the reviewed commit is gone
      throw e;
    }
    const lines = run(["log", "--first-parent", "--format=%H%x09%P%x09%s", `${reviewed}..${head}`]).split("\n").filter(Boolean);
    const commits = lines.map((l) => {
      const [sha, parents, ...subject] = l.split("\t");
      const ps = parents.split(" ").filter(Boolean);
      return { sha, parents: ps, subject: subject.join("\t"), mergesOnlyBase: ps.length > 1 && baseMerge(sha, ps) };
    });
    if (commits.length && commits.at(-1).parents[0] !== reviewed) return null; // reviewed is off the first-parent line
    const files = run(["diff", "--name-only", reviewed, head]).split("\n").filter(Boolean);
    return { commits, files };
  };
}

/**
 * Ancestry alone does not prove an update-branch merge is clean: it must also equal what git
 * produces merging the parents itself, so conflict edits or extra files refuse.
 * @param {object} io
 * @param {(args: string[]) => string} io.run  git, trimmed stdout; throws on a non-zero exit (error has `.status`).
 * @param {() => void} io.fetchHead            makes sure the PR head is present locally.
 * @returns {(commit: string, parents: string[]) => boolean}
 *   false for a conflict (merge-tree exits 1) or a merge that differs; any other git failure throws.
 */
export function makeCleanMerge({ run, fetchHead }) {
  return (commit, parents) => {
    if (parents.length !== 2) return false;
    fetchHead();
    let merged;
    try {
      merged = run(["merge-tree", "--write-tree", "--no-messages", parents[0], parents[1]]).split("\n")[0];
    } catch (e) {
      if (e?.status === 1) return false;
      throw e;
    }
    return merged === run(["rev-parse", `${commit}^{tree}`]);
  };
}
