// worktree.config.json: the one config file the chain and the factory read. Plain JS with no
// dependencies, because this directory is copied into repos that may not carry zod. The factory's
// view of its types is config.d.mts.

import fs from "node:fs";

export const CONFIG_VERSION = 1;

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
  refuseUnknown("", raw, ["schemaVersion", "base", "copy", "postSetup", "devServer", "review", "verify"]);
  return {
    schemaVersion: CONFIG_VERSION,
    base: parseBase(raw.base),
    copy: parseList("copy", raw.copy, isString),
    postSetup: parseList("postSetup", raw.postSetup, isCommand),
    devServer: parseDevServer(raw.devServer),
    review: parseReview(raw.review),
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

function parseDevServer(s) {
  if (s === undefined || s === null) return null;
  const { command, port, health = "/", expect = 200 } = s;
  if (!isCommand(command) || !Number.isInteger(port) || port < 1024 || !isString(health) || !health.startsWith("/") || !Number.isInteger(expect)) {
    fail(`"devServer" needs a command array, an integer port >= 1024, and optional health (a path starting with "/") and expect`);
  }
  refuseUnknown("devServer.", s, ["command", "port", "health", "expect"]);
  return { command, port, health, expect };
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
