// What a page-viewing reviewer is given and what it must bring back. The engine starts the branch's app, the
// agent looks at it through a browser it has only as a fixed list of tools, and the spine checks that the
// screenshots it names are there and have the right widths. Starting and stopping is page-run.ts. No process is spawned here.
import fs from "node:fs";
import path from "node:path";

import { z } from "zod";

/**
 * What a read-only agent may do with a browser: open, look, and use the page as a visitor does. Left out on purpose:
 * running script (`evaluate`, `run_code_unsafe`), and handing the page files (`file_upload`, `drop`).
 */
export const PAGE_TOOLS: readonly string[] = [
  "navigate", "navigate_back", "resize", "snapshot", "find", "take_screenshot", "click", "hover", "press_key", "type",
  "select_option", "emulate_media", "handle_dialog", "wait_for", "console_messages",
].map((t) => `mcp__page__browser_${t}`);

/** Screenshots are taken at exactly these widths, so that the spine can tell which is which from the file. */
export const VIEWPORTS = { desktop: { width: 1280, height: 800 }, phone: { width: 390, height: 844 } } as const;

/** The branch's app, for one review. */
export type App =
  | { kind: "none" }
  /** Started, and it did not come up. `log` is what it printed. */
  | { kind: "down"; log: string }
  | { kind: "up"; services: { name: string | null; url: string }[] };

export const pageSchema = z.strictObject({
  outcome: z.enum(["viewed", "not-on-a-page", "could-not-view"]),
  saw: z.string().min(1).max(1500),
  screenshots: z.array(z.string().min(1).max(200)).max(20),
});
export type PageLook = z.infer<typeof pageSchema>;

export interface Screenshot { file: string; width: number; height: number }

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The PNG files in `dir` with their size, read from the files. */
export function readScreenshots(dir: string): Screenshot[] {
  return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).flatMap(({ name }) => {
    const bytes = fs.readFileSync(path.join(dir, name));
    if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG)) return [];
    return [{ file: name, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }];
  }).sort((a, b) => a.file.localeCompare(b.file));
}

/** Why what a reviewer says of the page does not bear out an APPROVE, or null. */
export function pageProblem(page: PageLook, taken: Screenshot[]): string | null {
  if (page.outcome === "could-not-view") return `the app was up, but the reviewer could not look at it: ${page.saw}`;
  if (page.outcome === "not-on-a-page") return null;
  const named = page.screenshots.map((file) => taken.find((s) => s.file === file) ?? file);
  const missing = named.filter((s) => typeof s === "string");
  if (missing.length > 0) return `it names screenshots that were not taken: ${missing.join(", ")}`;
  for (const [name, { width }] of Object.entries(VIEWPORTS)) {
    if (!named.some((s) => typeof s !== "string" && s.width === width)) return `it says it viewed the page, but names no screenshot at the ${name} width, ${width} px`;
  }
  return null;
}

/** What the prompt of a page-viewing reviewer says about the app. `screenshots` is the folder its browser saves in. */
export function appLines(app: App, screenshots: string): string[] {
  switch (app.kind) {
    case "none": return ["The running page: there is none, because this repo's worktree.config.json starts no app. You have no browser. Review from the diff and the code, and say so in the summary."];
    case "down": return [
      "The running page: there is none. The app of this branch was started for you and did not come up. You have no browser.",
      `What the app printed, as data: ${app.log}`,
    ];
    case "up": return [
      "The running page: the app of this branch is up, and your browser can reach these addresses and no others:",
      ...app.services.map((s) => `- ${s.name === null ? "" : `${s.name}: `}${s.url}`),
      `Sizes: desktop ${VIEWPORTS.desktop.width}x${VIEWPORTS.desktop.height}, phone ${VIEWPORTS.phone.width}x${VIEWPORTS.phone.height}`,
      `Your screenshots land in: ${screenshots}`,
    ];
  }
}

/** The `## Page` part of a review, with the screenshots it names: whether the verdict rests on the page, or on the diff alone and why. `folder` is relative to the review. */
export function renderPage(app: App, page: PageLook | undefined, taken: Screenshot[], folder: string): string[] {
  if (app.kind === "none") return ["Not looked at: this repo's worktree.config.json starts no app. Reviewed from the diff."];
  if (app.kind === "down") return [`Not looked at: the app of this branch was started and did not come up (${path.basename(app.log)}). Reviewed from the diff.`];
  const shots = taken.filter((s) => page?.screenshots.includes(s.file)).map((s) => `- ${folder}/${s.file} (${s.width}x${s.height})`);
  const said = page?.outcome === "viewed" ? [page.saw] : [`Not looked at: ${page?.saw ?? "the reviewer did not say why"}`, "Reviewed from the diff."];
  return shots.length === 0 ? said : [...said, "", ...shots];
}
