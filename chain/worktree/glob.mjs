// The one path pattern syntax: `appPaths` and `environment.paths` in worktree.config.json, and the factory's
// `protectedPaths` and `surfacePaths` (factory/src/glob.ts). Pure.

/** `dir/**` matches anything under dir; `*` stays within one path segment. Everything else stands for itself. */
export function globToRegExp(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      out += ".*";
      i += 1;
      if (glob[i + 1] === "/") i += 1;
    } else if (c === "*") out += "[^/]*";
    else out += c.replace(/[.+^${}()|[\]\\?]/g, "\\$&");
  }
  // `s`: with -z, git returns names intact, and a name may contain a newline,
  // which `.` would not match.
  return new RegExp(`^${out}$`, "s");
}
