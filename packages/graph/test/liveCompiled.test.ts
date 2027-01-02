// Live lighting on compiled output: container runs dist/*.js while
// nodes carry TypeScript source lines. Attach must still arm and
// light, via source maps when present, else by name in the script.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexFiles } from "../../shared/src/indexer.ts";
import { startLiveAttach } from "../src/live.ts";
import {
  decodeSourceMap, generatedPositionFor,
} from "../../shared/src/sourceMap.ts";
import { findCompiledDefinition } from "../../shared/src/liveAttach.ts";

const SOURCE = [
  "export function loadFeed(page: number): string {",
  "  const label = `feed-${page}`;",
  "  return label.toUpperCase();",
  "}",
  "export const routes = {",
  "  get(path: string, handler: () => string) { return handler; },",
  "};",
  "routes.get('/feed', () => {",
  "  return loadFeed(1);",
  "});",
  "",
].join("\n");

// Compiled shape: banner + helpers shift every line, types gone.
const COMPILED = [
  '"use strict";',
  "// compiled banner",
  "Object.defineProperty(exports, '__esModule', { value: true });",
  "function loadFeed(page) {",
  "  const label = `feed-${page}`;",
  "  return label.toUpperCase();",
  "}",
  "exports.loadFeed = loadFeed;",
  "const routes = {",
  "  get(path, handler) { return handler; },",
  "};",
  "const handler = routes.get('/feed', () => {",
  "  return loadFeed(1);",
  "});",
  "setInterval(() => { handler(); }, 50);",
  "",
].join("\n");

async function spawnInspector(scriptPath: string): Promise<{
  child: ChildProcess; url: string;
}> {
  const child = spawn(process.execPath,
    ["--inspect=127.0.0.1:0", scriptPath],
    { stdio: ["ignore", "ignore", "pipe"] });
  const url = await new Promise<string>((resolve, reject) => {
    let buffer = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const match = buffer.match(/ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (match) resolve(`http://127.0.0.1:${match[1]}`);
    });
    child.on("exit", () => reject(new Error("child exited early")));
    setTimeout(() => reject(new Error("no inspector line")), 5000);
  });
  return { child, url };
}

test("source map VLQ decodes generated positions", () => {
  // Hand-built map: generated line 3 (0-based) maps to source
  // line 0, generated line 4 -> source line 1, etc.
  const map = decodeSourceMap({
    version: 3,
    sources: ["../src/feed.ts"],
    names: [],
    mappings: ";;;AAAA;AACA;AACA",
  });
  assert.ok(map);
  assert.deepEqual(generatedPositionFor(map, 0), { line: 3, column: 0 });
  assert.deepEqual(generatedPositionFor(map, 2), { line: 5, column: 0 });
  assert.equal(generatedPositionFor(map, 9), undefined);
});

test("name fallback finds function and route handler in compiled JS", () => {
  const fn = findCompiledDefinition(COMPILED, "loadFeed");
  assert.equal(fn?.line, 3); // 0-based, function loadFeed line
  const route = findCompiledDefinition(COMPILED, "GET /feed");
  assert.ok(route);
  assert.ok(route.line >= 11 && route.line <= 12, `route line ${route.line}`);
  assert.equal(findCompiledDefinition(COMPILED, "missingName"), undefined);
});

test("attach lights compiled dist nodes by name, banner counts armed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codecelot-compiled-"));
  mkdirSync(join(dir, "server", "dist"), { recursive: true });
  mkdirSync(join(dir, "server", "src"), { recursive: true });
  const scriptPath = join(dir, "server", "dist", "feed.js");
  writeFileSync(scriptPath, COMPILED);
  writeFileSync(join(dir, "server", "src", "feed.ts"), SOURCE);
  const { child, url } = await spawnInspector(scriptPath);
  try {
    const index = indexFiles([{ path: "server/src/feed.ts", text: SOURCE }]);
    const loadFeed = index.nodes.find((node) => node.name === "loadFeed");
    assert.ok(loadFeed, JSON.stringify(index.nodes.map((n) => n.name)));
    const lit: string[] = [];
    const captured: Array<Record<string, string> | undefined> = [];
    const states: string[] = [];
    const session = startLiveAttach(
      { attachUrl: url, workspaceRoot: dir }, index,
      (nodeId, values) => { lit.push(nodeId); captured.push(values); },
      (_running, note) => states.push(note));
    const deadline = Date.now() + 6000;
    while ((!lit.includes(loadFeed.id)
      || !captured.some((values) => values?.page === "1"))
      && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(lit.includes(loadFeed.id),
      `expected loadFeed lit, got ${JSON.stringify(lit)} ` +
      `states ${states.join(" | ")}`);
    assert.ok(states.some((note) => /armed/.test(note)),
      `expected armed count banner, got ${states.join(" | ")}`);
    // Timeline tracked values: primitive locals at the breakpoint.
    assert.ok(captured.some((values) => values?.page === "1"),
      `expected captured local page=1, got ${JSON.stringify(captured)}`);
    session.stop();
  } finally {
    child.kill();
  }
});

test("attach lights renamed compiled nodes through workspace .map", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codecelot-compiled-map-"));
  mkdirSync(join(dir, "server", "dist"), { recursive: true });
  mkdirSync(join(dir, "server", "src"), { recursive: true });
  const scriptPath = join(dir, "server", "dist", "feed.js");
  // Renamed by the bundler: name fallback cannot find loadFeed.
  writeFileSync(scriptPath, [
    '"use strict";',
    "// bundle banner",
    "function a(page) {",
    "  return `feed-${page}`.toUpperCase();",
    "}",
    "setInterval(() => { a(1); }, 50);",
    "//# sourceMappingURL=feed.js.map",
    "",
  ].join("\n"));
  // Generated line 3 (0-based, the return) maps to source line 1
  // (0-based, loadFeed body first statement).
  writeFileSync(`${scriptPath}.map`, JSON.stringify({
    version: 3,
    file: "feed.js",
    sources: ["../src/feed.ts"],
    names: [],
    mappings: ";;;AACA",
  }));
  writeFileSync(join(dir, "server", "src", "feed.ts"), SOURCE);
  const { child, url } = await spawnInspector(scriptPath);
  try {
    const index = indexFiles([{ path: "server/src/feed.ts", text: SOURCE }]);
    const loadFeed = index.nodes.find((node) => node.name === "loadFeed");
    assert.ok(loadFeed);
    const lit: string[] = [];
    const states: string[] = [];
    const session = startLiveAttach(
      { attachUrl: url, workspaceRoot: dir }, index,
      (nodeId) => lit.push(nodeId),
      (_running, note) => states.push(note));
    const deadline = Date.now() + 6000;
    while ((!lit.includes(loadFeed.id)
      || !states.some((note) => /nodes armed/.test(note)))
      && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(lit.includes(loadFeed.id),
      `expected loadFeed lit via map, got ${JSON.stringify(lit)} ` +
      `states ${states.join(" | ")}`);
    assert.ok(states.some((note) => /[1-9]\d* source map/.test(note)),
      `expected source map count in banner, got ${states.join(" | ")}`);
    session.stop();
  } finally {
    child.kill();
  }
});
