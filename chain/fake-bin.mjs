// For the CLI tests: stand-ins for commands a machine may lack, such as pnpm and yarn, found on PATH before the real ones.
// Never shipped (it is not in the chain manifest).
import fs from "node:fs";
import path from "node:path";

/** The variable as this process spells it: `Path` on Windows, and a second spelling would be ignored. */
const PATH = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";

/**
 * Write one command per name into `dir`, each running `body` in Node with the command's name as argument 2 and its
 * own arguments after it.
 * @param {string} body  CommonJS source
 * @returns {Record<string, string>} the environment that finds them
 */
export function fakeBin(dir, names, body) {
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, "fake.cjs");
  fs.writeFileSync(script, body);
  for (const name of names) {
    fs.writeFileSync(path.join(dir, `${name}.cmd`), `@"${process.execPath}" "${script}" ${name} %*\r\n`);
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" ${name} "$@"\n`, { mode: 0o755 });
  }
  return { ...process.env, [PATH]: `${dir}${path.delimiter}${process.env[PATH]}` };
}

/**
 * Stand-ins for package managers that note how they were called, and fail with 30 lines of output while `failing(true)`.
 * @returns {{ env: Record<string, string>, ran: () => string[], failing: (on: boolean) => void, during: (body: string) => void }}
 *   `ran`: one `<command> in <folder>` per call; `during`: CommonJS source that each call runs
 */
export function fakeManagers(dir, names) {
  const [log, fail, hook] = ["ran.log", "fail", "during.cjs"].map((f) => path.join(dir, f));
  const env = fakeBin(dir, names, `const fs = require("fs");
fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + " in " + require("path").basename(process.cwd()) + "\\n");
if (fs.existsSync(${JSON.stringify(hook)})) require(${JSON.stringify(hook)});
if (fs.existsSync(${JSON.stringify(fail)})) { for (let i = 1; i <= 30; i++) console.log("line " + i); process.exitCode = 7; }`);
  return {
    env,
    ran: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []),
    failing: (on) => (on ? fs.writeFileSync(fail, "") : fs.rmSync(fail, { force: true })),
    during: (body) => fs.writeFileSync(hook, body),
  };
}
