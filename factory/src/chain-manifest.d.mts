export const TEMPLATE_REPO: string;
export const STATIONS: string[];
export const STOP_HOOK_COMMAND: string;
export interface ChainFile {
  from: string;
  to: string;
  kind: "owned" | "starter" | "config";
}
export function chainFiles(root: string): ChainFile[];
export const FACTORY_DIRS: string[];
export function factoryFiles(root: string): string[];
export const FACTORY_ALLOW: string[];
export function withChainSettings(settings: Record<string, any>): Record<string, any>;
export function settingsText(settings: Record<string, any>): string;
export function repoOfRemote(url: string): string | null;
export function normalise(buf: Buffer): Buffer;
export function shippedBefore(lock: { chain?: Record<string, string> | undefined; factory?: Record<string, string> | undefined; starters?: Record<string, { text: string | null }> | undefined }): Record<string, string>;
export function starterRepo(origin: string | null, last: string | null | undefined): string | null;
export function render(buf: Buffer, repo?: string | null): string;
