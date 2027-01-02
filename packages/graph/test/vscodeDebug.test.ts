// VS Code debugger mapping: DAP stopped events, stack frames to
// nodes, breakpoint counts, variable sanitization.
import test from "node:test";
import assert from "node:assert/strict";
import { indexFiles } from "../../shared/src/indexer.ts";
import {
  breakpointCountsByNode, dapVariablesToValues, nodeAtLocation,
  parseStoppedEvent, stackFrameNodes,
} from "../../shared/src/vscodeDebug.ts";

const FILES = [{
  path: "server/feed.ts",
  text: [
    "export function loadList(page: number) {",
    "  return page + 1;",
    "}",
    "export function handler() {",
    "  return loadList(1);",
    "}",
  ].join("\n"),
}];

test("parseStoppedEvent accepts only DAP stopped events", () => {
  assert.deepEqual(
    parseStoppedEvent({
      type: "event", event: "stopped",
      body: { threadId: 1, reason: "breakpoint" },
    }),
    { threadId: 1, reason: "breakpoint" });
  assert.equal(parseStoppedEvent({
    type: "event", event: "continued", body: { threadId: 1 },
  }), undefined);
  assert.equal(parseStoppedEvent({ type: "response" }), undefined);
  assert.equal(parseStoppedEvent(null), undefined);
  assert.equal(parseStoppedEvent({
    type: "event", event: "stopped", body: {},
  }), undefined);
});

test("stack frames map to containing nodes, outside dropped", () => {
  const index = indexFiles(FILES);
  assert.equal(nodeAtLocation(index, "server/feed.ts", 2)?.name, "loadList");
  const mapped = stackFrameNodes(index, [
    { id: 1, name: "loadList", source: { path: "/ws/server/feed.ts" }, line: 2 },
    { id: 2, name: "handler", source: { path: "/ws/server/feed.ts" }, line: 5 },
    { id: 3, name: "external", source: { path: "/elsewhere/x.js" }, line: 1 },
    { id: 4, name: "loadList again", source: { path: "/ws/server/feed.ts" }, line: 1 },
  ], (absolute) => absolute.startsWith("/ws/")
    ? absolute.slice(4) : undefined);
  assert.deepEqual(mapped.map((entry) => entry.node.name),
    ["loadList", "handler"]);
});

test("breakpoint counts group by containing node, disabled skipped", () => {
  const index = indexFiles(FILES);
  const counts = breakpointCountsByNode(index, [
    { file: "server/feed.ts", line: 2, enabled: true },
    { file: "server/feed.ts", line: 5, enabled: true },
    { file: "server/feed.ts", line: 5, enabled: false },
    { file: "server/other.ts", line: 1, enabled: true },
  ]);
  const loadList = index.nodes.find((node) => node.name === "loadList");
  const handler = index.nodes.find((node) => node.name === "handler");
  assert.equal(counts[loadList?.id ?? ""], 1);
  assert.equal(counts[handler?.id ?? ""], 1);
});

test("DAP variables become capped redacted tracked values", () => {
  const values = dapVariablesToValues([
    { name: "page", value: "2", type: "number" },
    { name: "password", value: "hunter2" },
    { name: "user", value: "Object", type: "Object" },
  ]);
  assert.deepEqual(values, { page: "2", user: "Object" });
});
