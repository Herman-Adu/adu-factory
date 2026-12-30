// The types of what the factory (factory/src, TypeScript) uses of app-check.mjs; not the whole module.
import type { ChainConfig } from "./config.mjs";
/** The first file that is part of how the environment is built or run (`environment.paths`); undefined when there is none. */
export function environmentFile(config: Pick<ChainConfig, "environment">, files: string[]): string | undefined;
