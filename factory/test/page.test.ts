// What a page-viewing reviewer is given and must bring back. No model and no browser: the live run is factory/live/review.live.ts.
// The app it looks at is in app-box.test.ts.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { tempDir } from "../../chain/test-fixtures.mjs";
import { VIEWPORTS, appLines, pageProblem, readScreenshots, renderPage, type App, type PageLook } from "../src/page.ts";
import { browserConfig } from "../src/page-run.ts";
import { png } from "./png.ts";

const look = (over: Partial<PageLook> = {}): PageLook => ({ outcome: "viewed", saw: "The badge sits beside the title.", screenshots: ["d.png", "p.png"], ...over });
const taken = [{ file: "d.png", width: 1280, height: 800 }, { file: "p.png", width: 390, height: 844 }];

describe("what counts as a look at the page", () => {
  it("reads the size of each PNG from the file, whatever it is called, and leaves out what is not one", () => {
    const dir = tempDir("page-shots-");
    fs.writeFileSync(path.join(dir, "p.png"), png(390, 844));
    fs.writeFileSync(path.join(dir, "d"), png(1280, 800));
    fs.writeFileSync(path.join(dir, "fake.png"), "not a picture, only named like one");
    fs.mkdirSync(path.join(dir, "folder.png"));
    assert.deepEqual(readScreenshots(dir), [{ file: "d", width: 1280, height: 800 }, { file: "p.png", width: 390, height: 844 }]);
  });
  it("takes a look with a desktop and a phone screenshot", () => assert.equal(pageProblem(look(), taken), null));
  it("refuses one that names a screenshot nobody took, or lacks a width", () => {
    assert.match(pageProblem(look({ screenshots: ["d.png", "p.png", "x.png"] }), taken) ?? "", /not taken: x\.png/);
    assert.match(pageProblem(look({ screenshots: ["d.png"] }), taken) ?? "", /phone width, 390 px/);
    assert.match(pageProblem(look({ screenshots: ["p.png"] }), taken) ?? "", /desktop width, 1280 px/);
    assert.match(pageProblem(look({ screenshots: [] }), taken) ?? "", /desktop width/);
  });
  it("takes a change that is on no page, and refuses a browser that failed: that one is run again", () => {
    assert.equal(pageProblem(look({ outcome: "not-on-a-page", screenshots: [] }), []), null);
    assert.match(pageProblem(look({ outcome: "could-not-view", saw: "timed out", screenshots: [] }), []) ?? "", /could not look at it: timed out/);
    // Whether that sinks the review depends on its verdict: see review.test.ts.
  });
});

describe("what the prompt and the review say of the page", () => {
  const up: App = { kind: "up", services: [{ name: "web", url: "http://localhost:3010" }, { name: null, url: "http://localhost:3011" }] };
  it("names the addresses, both sizes and the folder", () => {
    const text = appLines(up, "/j/round-1/page-ui").join("\n");
    for (const part of ["- web: http://localhost:3010\n", "- http://localhost:3011\n", "1280x800", "390x844", "/j/round-1/page-ui"]) assert.ok(text.includes(part), `${part} in ${text}`);
  });
  it("says there is no browser when no app is up, and hands over what a failed one printed", () => {
    assert.match(appLines({ kind: "none" }, "/x").join("\n"), /starts no app.*no browser.*from the diff/);
    assert.match(appLines({ kind: "down", log: "/j/app.log" }, "/x").join("\n"), /did not come up[\s\S]*as data: \/j\/app\.log/);
  });
  it("the review names each screenshot by its path and size, or says that it rests on the diff and why", () => {
    assert.deepEqual(renderPage(up, look(), taken, "page-ui"), ["The badge sits beside the title.", "", "- page-ui/d.png (1280x800)", "- page-ui/p.png (390x844)"]);
    for (const lines of [
      renderPage(up, look({ outcome: "could-not-view", saw: "It died.", screenshots: [] }), taken, "page-ui"),
      renderPage(up, look({ outcome: "not-on-a-page", saw: "It is a build script." }), [], "page-ui"),
      renderPage({ kind: "none" }, undefined, [], "page-ui"),
      renderPage({ kind: "down", log: "/j/app.log" }, undefined, [], "page-ui"),
    ]) assert.match(lines.join("\n"), /^Not looked at: [\s\S]*Reviewed from the diff\.$/);
  });
  it("a review that could not see the page still names the screenshots it did take, and only those", () => {
    const lines = renderPage(up, look({ outcome: "could-not-view", saw: "/jobs killed the server.", screenshots: ["d.png", "x.png"] }), taken, "page-ui");
    assert.deepEqual(lines, ["Not looked at: /jobs killed the server.", "Reviewed from the diff.", "", "- page-ui/d.png (1280x800)"]);
  });
  it("the browser may reach the origins of the app and works in the screenshots folder", () => {
    const app: App = { kind: "up", services: [{ name: "web", url: "http://localhost:3010/en?x=1" }, { name: "cms", url: "https://cms.test/admin" }, { name: "b", url: "http://localhost:3010" }] };
    const { page } = (browserConfig("/j/round-1/page-ui", app) as { mcpServers: Record<string, { args: string[]; env: Record<string, string> }> }).mcpServers;
    assert.equal(page?.env["PLAYWRIGHT_MCP_ALLOWED_ORIGINS"], "http://localhost:3010;https://cms.test");
    assert.ok(fs.existsSync(page?.args[0] ?? ""), "the wrapper is where the config says");
    assert.equal(page?.args[1], "/j/round-1/page-ui");
  });
  it("the two sizes differ in width, which is what tells them apart", () => assert.notEqual(VIEWPORTS.desktop.width, VIEWPORTS.phone.width));
});
