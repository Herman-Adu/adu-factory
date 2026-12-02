export const TEMPLATE_REPO: string;
export const STATIONS: string[];
export const STOP_HOOK_COMMAND: string;
export interface ChainFile {
  from: string;
  to: string;
  kind: "owned" | "starter";
}
export function chainFiles(root: string): ChainFile[];
export function withStopHook(settings: Record<string, any>): Record<string, any>;
export function settingsText(settings: Record<string, any>): string;
export function normalise(buf: Buffer): Buffer;
export function render(buf: Buffer, repo?: string): string;
