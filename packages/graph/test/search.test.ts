// Jan 2 round: client group flash at App scope, global search.
import test from "node:test";
import assert from "node:assert/strict";
import { buildScopeView } from "../../shared/src/scope.ts";
import {
  enqueueLitEntries, litDisplayState,
} from "../../shared/src/liveSessions.ts";
import { searchIndex, searchScore } from "../../shared/src/search.ts";
import type { GraphIndex, GraphNode } from "../../shared/src/types.ts";

const node = (
  id: string, name: string, file: string,
  extra: Partial<GraphNode> = {},
): GraphNode => ({
  id, name, kind: "function",
  range: { file, startLine: 10, endLine: 20 },
  entryPoint: false, inputs: [], sideEffects: [],
  confidence: "resolved", ...extra,
});

const index: GraphIndex = {
  nodes: [
    node("client/src/views/Feed.vue#loadFeed", "loadFeed",
      "client/src/views/Feed.vue", {
        inputs: [{ name: "searchQuery", typeText: "string" }],
        emits: ["deleted"],
      }),
    node("client/src/api.ts#feed", "feed", "client/src/api.ts",
      { kind: "method" }),
    node("server/src/routes/feed.ts#toPostCards", "toPostCards",
      "server/src/routes/feed.ts"),
    node("server/src/db.ts#getDb", "getDb", "server/src/db.ts"),
  ],
  wires: [],
  filesScanned: 4,
  indexMillis: 1,
};

test("client group lights from frontend member hits at App scope", () => {
  const view = buildScopeView(index, { level: "app" });
  const client = view.nodes.find((display) => display.name === "client");
  const server = view.nodes.find((display) => display.name === "server");
  assert.ok(client && server);
  // Reload burst: both client members hit, then a repeat hit.
  let entries = enqueueLitEntries([], [
    "client/src/views/Feed.vue#loadFeed", "client/src/api.ts#feed",
  ], 1000, 600, 0).entries;
  let state = litDisplayState(view.nodes, entries, 1100);
  assert.equal(state.get(client.id)?.lit, true);
  assert.equal(state.get(client.id)?.hitCount, 2);
  assert.equal(state.get(server.id)?.lit, false);
  const firstSeq = state.get(client.id)?.latestSeq ?? -1;
  // Repeat hit while still lit: latestSeq advances so the flash
  // overlay remounts and pulses again instead of staying dead.
  entries = enqueueLitEntries(
    entries, ["client/src/api.ts#feed"], 1200, 600, 2).entries;
  state = litDisplayState(view.nodes, entries, 1250);
  assert.equal(state.get(client.id)?.lit, true);
  assert.ok((state.get(client.id)?.latestSeq ?? -1) > firstSeq);
  // After expiry nothing is lit.
  state = litDisplayState(view.nodes, entries, 5000);
  assert.equal(state.get(client.id)?.lit, false);
});

test("global search ranks exact function over file and fuzzy", () => {
  const results = searchIndex(index, "feed");
  assert.equal(results[0].label, "feed");
  assert.equal(results[0].kind, "method");
  assert.ok(results.some((result) =>
    result.kind === "file" && result.label === "feed.ts"));
  assert.ok(results.some((result) => result.label === "loadFeed"));
});

test("global search finds variables, events, and files", () => {
  const variable = searchIndex(index, "searchQuery");
  assert.equal(variable[0].kind, "variable");
  assert.equal(variable[0].nodeId,
    "client/src/views/Feed.vue#loadFeed");
  const event = searchIndex(index, "deleted");
  assert.equal(event[0].kind, "event");
  const file = searchIndex(index, "Feed.vue");
  assert.ok(file.some((result) =>
    result.kind === "file" && result.file.endsWith("Feed.vue")));
  assert.deepEqual(searchIndex(index, "  "), []);
  assert.deepEqual(searchIndex(index, "zzzznope"), []);
});

test("search score: exact > prefix > contains > fuzzy", () => {
  assert.ok(searchScore("feed", "feed") > searchScore("feedList", "feed"));
  assert.ok(searchScore("feedList", "feed")
    > searchScore("loadFeed", "feed"));
  assert.ok(searchScore("loadFeed", "feed")
    > searchScore("filed", "feed"));
  assert.equal(searchScore("abc", "xyz"), -1);
});
