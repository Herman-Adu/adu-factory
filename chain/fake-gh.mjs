// For the CLI tests: run the engine with `gh` answered in-process, so nothing reaches the network.
// Never shipped (it is not in the chain manifest).
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Write a preload that answers every `gh` call, and return the node arguments that load it.
 * @param {string} dir   where the preload is written; a second call for the same dir replaces it.
 * @param {string} body  the body of `(args, call) => string`: the gh arguments, the same joined by spaces, and the stdout to answer with.
 * @returns {string[]}
 */
export function fakeGh(dir, body) {
  const file = path.join(dir, "fake-gh.mjs");
  fs.writeFileSync(
    file,
    `import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const real = cp.execFileSync;
const answer = (args, call) => {
${body}
};
cp.execFileSync = (cmd, args, opts) => (cmd === "gh" ? answer(args, args.join(" ")) : real(cmd, args, opts));
syncBuiltinESMExports();
`,
  );
  return ["--import", pathToFileURL(file).href];
}
