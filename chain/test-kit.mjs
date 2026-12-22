// The engine's tests were written against vitest. This repo runs node:test with
// no framework, so this maps the handful of vitest names they use onto
// node:test and node:assert. Test code is otherwise unchanged.
// Limits: toMatchObject is a shallow per-key deepEqual (not a recursive subset),
// toEqual is strict, it.each takes single values with one %s or objects with $key, and toThrow takes a
// RegExp, and `.not` covers only toContain and toMatch. Extend here before porting a test that needs more.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it as nodeIt } from "node:test";

const format = (title, arg) =>
  title.replace("%s", () => String(arg)).replace(/\$(\w+)/g, (token, key) => (arg !== null && typeof arg === "object" && Object.hasOwn(arg, key) ? String(arg[key]) : token));

export const it = Object.assign((...args) => nodeIt(...args), {
  each: (cases) => (title, fn) => {
    for (const c of cases) nodeIt(format(title, c), () => fn(c));
  },
});

function matches(actual, expected) {
  for (const [k, v] of Object.entries(expected)) assert.deepEqual(actual?.[k], v);
}

export function expect(actual) {
  const base = {
    toBe: (e) => assert.strictEqual(actual, e),
    toEqual: (e) => assert.deepEqual(actual, e),
    toBeNull: () => assert.strictEqual(actual, null),
    toContain: (e) => assert.ok(actual.includes(e), `expected ${JSON.stringify(actual)} to contain ${JSON.stringify(e)}`),
    toMatch: (re) => assert.match(actual, re),
    toMatchObject: (e) => matches(actual, e),
    toBeLessThan: (e) => assert.ok(actual < e, `expected ${actual} < ${e}`),
    toBeLessThanOrEqual: (e) => assert.ok(actual <= e, `expected ${actual} <= ${e}`),
    toThrow: (re) => assert.throws(actual, re),
  };
  base.not = {
    toMatch: (re) => assert.doesNotMatch(actual, re),
    toContain: (e) => assert.ok(!actual.includes(e), `expected ${JSON.stringify(actual)} not to contain ${JSON.stringify(e)}`),
  };
  return base;
}

export { afterEach, beforeEach, describe };
