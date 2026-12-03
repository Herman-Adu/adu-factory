// The Claude Code version the spine's launch flags need.
//
// Each flag is version-gated in the Claude Code docs: `--restricted` 2.1.248,
// `--permission-prompts` 2.1.259, the `--agents` file form 2.1.281. The highest
// gate is the minimum. An older install fails at launch or ignores a flag, so
// install checks it once, up front.
export const MIN_CLAUDE_VERSION = "2.1.281"; // --agents file form

type Triple = [number, number, number];

const triple = (v: string): Triple => v.split(".").map(Number) as Triple;

/** Reads `major.minor.patch` from the start of `claude --version` output ("2.1.333 (Claude Code)"). */
export function parseClaudeVersion(output: string): Triple | null {
  const m = /^\s*(\d+)\.(\d+)\.(\d+)\b/.exec(output);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export type VersionCheck = { ok: true; version: string } | { ok: false; message: string };

export function checkClaudeVersion(output: string, min: Triple = triple(MIN_CLAUDE_VERSION)): VersionCheck {
  const required = min.join(".");
  const got = parseClaudeVersion(output);
  if (!got) return { ok: false, message: `could not read a version from \`claude --version\` (got ${JSON.stringify(output.trim())}); ${required} or newer is required` };
  const version = got.join(".");
  for (let i = 0; i < 3; i++) {
    if (got[i]! > min[i]!) return { ok: true, version };
    if (got[i]! < min[i]!) return { ok: false, message: `claude ${version} is installed; ${required} or newer is required` };
  }
  return { ok: true, version };
}

/**
 * What install does with `claude --version` output (null = no `claude` on PATH). A missing
 * binary only warns: install copies files and CI may not have Claude Code. The launch check
 * (`launchAgent`) is the authoritative one and refuses a missing or too-old `claude`.
 */
export function installClaudeVerdict(output: string | null): { warn?: string; fail?: string; info?: string } {
  if (output === null) {
    return { warn: `\`claude\` was not found on PATH. The factory cannot launch an agent without Claude Code ${MIN_CLAUDE_VERSION} or newer.` };
  }
  const check = checkClaudeVersion(output);
  if (!check.ok) return { fail: check.message };
  return { info: `claude ${check.version} (needs ${MIN_CLAUDE_VERSION} or newer)` };
}
