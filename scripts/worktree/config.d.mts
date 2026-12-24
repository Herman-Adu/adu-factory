// The types the factory (factory/src, TypeScript) reads config.mjs through.
export interface DevServer {
  command: string[];
  port: number;
  health: string;
  expect: number;
}
export interface ChainConfig {
  schemaVersion: number;
  base: string;
  copy: string[];
  postSetup: string[][];
  devServer: DevServer | null;
  review: "copilot" | "local";
  verify: { steps: string[]; env: Record<string, string> };
}
/** Throws an Error naming the field: an unknown version, an unknown key or a malformed value. */
export function parseConfig(raw: unknown): ChainConfig;
/** The same for a file, which is named also when it is missing or not JSON. */
export function readConfig(file: string): ChainConfig;
