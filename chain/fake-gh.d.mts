// The types the factory's tests (factory/test, TypeScript) read fake-gh.mjs through.
/** Write a preload in `dir` that answers every `gh` call with `body`, that of `(args, call) => string`; returns the node arguments that load it. */
export function fakeGh(dir: string, body: string): string[];
