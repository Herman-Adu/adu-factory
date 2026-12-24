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
