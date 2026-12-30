// worktree.config.json: the one config file the chain and the factory read. Plain JS with no
// dependencies, because this directory is copied into repos that may not carry zod. The factory's
// view of its types is config.d.mts.

import fs from "node:fs";

export const CONFIG_VERSION = 1;

/** `{port}` in a server command, or `{port:<service>}` when it starts several. */
export const PORT_PLACEHOLDER = /\{port(?::([^{}]*))?\}/g;

const fail = (msg) => {
  throw new Error(`worktree.config.json: ${msg}`);
};

/** The config in `file`. Throws an Error that names the file, also when it is missing or not JSON. */
export function readConfig(file) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    fail(e.message);
  }
  return parseConfig(raw);
}

export function parseConfig(raw) {
  if (raw?.schemaVersion !== CONFIG_VERSION) {
    fail(`"schemaVersion" must be ${CONFIG_VERSION}, got ${JSON.stringify(raw?.schemaVersion)}`);
  }
  refuseUnknown("", raw, ["schemaVersion", "base", "copy", "postSetup", "devServer", "devServers", "environment", "appPaths", "review", "requiredChecks", "checksTimeoutMinutes", "mergeMethodCommand", "verify"]);
  if (raw.devServer && raw.devServers) fail(`has both "devServer" and "devServers"; list every server under "devServers"`);
  return {
    schemaVersion: CONFIG_VERSION,
    base: parseBase(raw.base),
    copy: parseList("copy", raw.copy, isString),
    postSetup: parseList("postSetup", raw.postSetup, isCommand),
    devServer: parseDevServer(raw.devServer),
    devServers: parseDevServers(raw.devServers),
    environment: parseEnvironment(raw.environment),
    appPaths: raw.appPaths === undefined ? null : parsePaths("appPaths", raw.appPaths),
    review: parseReview(raw.review),
    requiredChecks: parseRequiredChecks(raw.requiredChecks),
    checksTimeoutMinutes: parseChecksTimeout(raw.checksTimeoutMinutes),
    mergeMethodCommand: parseMergeMethodCommand(raw.mergeMethodCommand),
    verify: parseVerify(raw.verify),
  };
}

/** A misspelt or retired key must not be dropped in silence: the setting it was meant to make would be missing. */
function refuseUnknown(prefix, object, known) {
  const extra = Object.keys(object).filter((k) => !known.includes(k)).map((k) => JSON.stringify(prefix + k));
  if (extra.length > 0) fail(`unknown key${extra.length > 1 ? "s" : ""} ${extra.join(", ")}; known here: ${known.join(", ")}`);
}

const isString = (v) => typeof v === "string" && v.length > 0;
const isCommand = (v) => Array.isArray(v) && v.length > 0 && v.every(isString);

function parseList(field, value, ok) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(ok)) fail(`"${field}" is malformed`);
  return value;
}

// Same rule `worktree.mjs create` applied to its base argument before this file existed.
function parseBase(base = "main") {
  if (typeof base !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(base)) fail(`"base" ${JSON.stringify(base)} is not a usable branch name`);
  return base;
}

// Who reviews before merge: Copilot (the default, so installed repos keep today's behaviour) or the
// local /code-review that make-pr runs, for a repo with Copilot review switched off.
export const REVIEW_MODES = ["copilot", "local"];

function parseReview(review = "copilot") {
  if (!REVIEW_MODES.includes(review)) fail(`"review" must be one of ${REVIEW_MODES.map((m) => JSON.stringify(m)).join(", ")}, got ${JSON.stringify(review)}`);
  return review;
}

/** Check names as GitHub shows them: a job's `name:`, or its id. None is allowed: what GitHub itself requires is then all there is. */
function parseRequiredChecks(names = ["verify", "conventions"]) {
  const usable = (n) => isString(n) && n.trim() === n;
  if (!Array.isArray(names) || !names.every(usable) || new Set(names).size !== names.length) {
    fail(`"requiredChecks" must be an array of check names, each once, got ${JSON.stringify(names)}`);
  }
  return [...names];
}

/** Null leaves each caller its own limit. */
function parseChecksTimeout(minutes) {
  if (minutes === undefined) return null;
  if (!Number.isInteger(minutes) || minutes < 1) fail(`"checksTimeoutMinutes" must be a whole number of minutes, 1 or more, got ${JSON.stringify(minutes)}`);
  return minutes;
}

/** The repo's own command that says how a PR is merged (merge-method.mjs). Null: every PR the same way. */
function parseMergeMethodCommand(command) {
  if (command === undefined || command === null) return null;
  if (!isCommand(command)) fail(`"mergeMethodCommand" must be a command array, got ${JSON.stringify(command)}`);
  return command;
}

/** How long to wait for the checks, in ms: the config's limit, or the caller's own. */
export const checksLimitMs = ({ checksTimeoutMinutes }, ownMs) => (checksTimeoutMinutes === null ? ownMs : checksTimeoutMinutes * 60_000);

/** Where a server answers, and with what. */
function parseAddress(who, { port, health = "/", expect = 200 }) {
  const isPort = Number.isInteger(port) && port >= 1024 && port <= 65535;
  if (!isPort || !isString(health) || !health.startsWith("/") || !Number.isInteger(expect)) {
    fail(`${who} needs an integer port from 1024 to 65535, and optional health (a path starting with "/") and expect`);
  }
  return { port, health, expect };
}

function parseDevServer(s) {
  if (s === undefined || s === null) return null;
  const { command } = s;
  if (!isCommand(command)) fail(`"devServer" needs a command array`);
  const address = parseAddress(`"devServer"`, s);
  refuseUnknown("devServer.", s, ["command", "port", "health", "expect"]);
  refuseUnfillable("devServer", command, [address]);
  return { command, ...address };
}

/** One command that starts several services. */
function parseDevServers(s) {
  if (s === undefined || s === null) return null;
  const { command, services } = s;
  if (!isCommand(command) || !Array.isArray(services) || services.length === 0) fail(`"devServers" needs a command array and "services" with at least one service`);
  refuseUnknown("devServers.", s, ["command", "services"]);
  const parsed = services.map(parseService);
  parsed.forEach((a, i) => {
    for (const b of parsed.slice(i + 1)) {
      if (a.name === b.name) fail(`"devServers.services" has two services named ${JSON.stringify(a.name)}`);
      if (a.port === b.port) fail(`"devServers.services" gives ${JSON.stringify(a.name)} and ${JSON.stringify(b.name)} the same port ${a.port}`);
    }
  });
  refuseUnfillable("devServers", command, parsed);
  return { command, services: parsed };
}

function parseService(s) {
  const { name } = s ?? {};
  if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) fail(`"devServers.services" has a service with no usable name (letters, digits, "-" and "_"), got ${JSON.stringify(name)}`);
  const address = parseAddress(`service ${JSON.stringify(name)}`, s);
  refuseUnknown("devServers.services.", s, ["name", "port", "health", "expect"]);
  return { name, ...address };
}

/** A port placeholder that stands for no one service would reach the command unfilled, or filled with a guess. */
function refuseUnfillable(field, command, services) {
  for (const [placeholder, name] of command.join(" ").matchAll(PORT_PLACEHOLDER)) {
    if (name === undefined && services.length > 1) fail(`${placeholder} in "${field}.command" could mean several services; name one, as in {port:${services[0].name}}`);
    if (name !== undefined && !services.some((s) => s.name === name)) fail(`${placeholder} in "${field}.command": there is no service ${JSON.stringify(name)}`);
  }
}

/** The repo's own commands for its app environment (containers, usually): the engine runs them and manages nothing itself. */
function parseEnvironment(e) {
  if (e === undefined || e === null) return null;
  const keys = ["start", "stop", "status"];
  for (const key of keys) if (!isCommand(e[key])) fail(`"environment.${key}" must be a command array`);
  refuseUnknown("environment.", e, [...keys, "paths"]);
  return { start: e.start, stop: e.stop, status: e.status, paths: e.paths === undefined ? [] : parsePaths("environment.paths", e.paths) };
}

/** Path patterns (glob.mjs). One spelled as no name git prints is refused: the check it is for would never speak, and nobody would know. */
function parsePaths(field, paths) {
  const usable = (p) => isString(p) && !/^!|[\\{]/.test(p) && p.split("/").every((part) => !["", ".", ".."].includes(part));
  if (!Array.isArray(paths) || paths.length === 0 || !paths.every(usable)) {
    fail(`"${field}" must list one or more path patterns from the repo's root, such as "src/**", with "/" between folders and no "/" at either end, no "." or ".." as a folder, no leading "!" and no "{", got ${JSON.stringify(paths)}`);
  }
  return [...paths];
}

function parseVerify(verify) {
  const parsed = { steps: parseSteps(verify?.steps), env: parseEnv(verify?.env) };
  refuseUnknown("verify.", verify, ["steps", "env"]);
  return parsed;
}

function parseEnv(env = {}) {
  const ok = env !== null && typeof env === "object" && !Array.isArray(env) && Object.values(env).every((v) => typeof v === "string");
  if (!ok) fail(`verify.env must map names to string values`);
  return { ...env };
}

// A step is a package.json script, run with the repo's package manager (`npm run <name>`). Refuse anything that could be read
// as a flag or split by a shell, and duplicates, which are almost always a copy-paste slip.
const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9:_.-]*$/;

function parseSteps(steps) {
  const bad = (why) => fail(`verify.steps ${why}`);
  if (!Array.isArray(steps) || steps.length === 0) bad("must be a non-empty array of package.json script names");
  for (const s of steps) {
    if (typeof s !== "string" || !SCRIPT_NAME.test(s)) bad(`has an unusable step ${JSON.stringify(s)}`);
  }
  if (new Set(steps).size !== steps.length) bad("lists a step twice");
  return [...steps];
}
