// The types the factory's tests (factory/test, TypeScript) read test-fixtures.mjs through.
/** A line for the source of any process a test starts, CommonJS or a module: it exits soon after the test process is gone. */
export const EXIT_WITH_TEST: string;
/** A new folder in the temp directory, removed once the tests of the calling file have run. */
export function tempDir(prefix: string): string;
/** `n` ports that nobody holds, that this process was not given before, and that the system gives to no other program by itself. */
export function freePorts(n: number): Promise<number[]>;
