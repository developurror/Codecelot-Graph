// Copy diagnostics: sanitized blob, stale-id resolution,
// client group mapping, arming plan (76 armed / 0 logpoints bug).
import test from "node:test";
import assert from "node:assert/strict";
import {
  clientGroupMapping, formatDiagnostics, resolveLiveNodeId,
  sanitizeDiagnosticText, summarizeHits,
} from "../../shared/src/diagnostics.ts";
import {
  armedLogMessage, isArmedLogMessage, planArming,
} from "../../shared/src/browserLive.ts";
import type { GraphIndex } from "../../shared/src/types.ts";

const node = (id: string, file: string, name: string, line = 10) => ({
  id, name, kind: "function" as const,
  range: { file, startLine: line, endLine: line + 5 },
  entryPoint: false, inputs: [], sideEffects: [],
  confidence: "resolved" as const,
});

const index: GraphIndex = {
  nodes: [
    node("client/src/api.ts#feed", "client/src/api.ts", "feed"),
    node("client/src/views/Feed.vue#loadFeed@120",
      "client/src/views/Feed.vue", "loadFeed", 120),
    node("client/src/views/Feed.vue#loadFeed@200",
      "client/src/views/Feed.vue", "loadFeed", 200),
    node("server/src/routes/feed.ts#route:GET /feed",
      "server/src/routes/feed.ts", "GET /feed"),
  ],
  wires: [], filesScanned: 3, indexMillis: 1,
};

test("sanitize strips home, workspace root, and secrets", () => {
  const out = sanitizeDiagnosticText(
    "/home/semy/dev/app/client/src/api.ts token=abc123 " +
    "/opt/secret/dir/file.ts client/src/api.ts#feed",
    ["/home/semy/dev/app"]);
  assert.doesNotMatch(out, /semy|abc123/);
  assert.match(out, /<workspace>\/client\/src\/api\.ts/);
  assert.match(out, /client\/src\/api\.ts#feed/);
});

test("stale duplicate id resolves to nearest line after re-index", () => {
  // Armed at @118, file edited, duplicates now @120 and @200.
  const resolved = resolveLiveNodeId(
    index, "client/src/views/Feed.vue#loadFeed@118");
  assert.equal(resolved.nodeId,
    "client/src/views/Feed.vue#loadFeed@120");
  assert.equal(resolved.remapped, true);
  const exact = resolveLiveNodeId(index, "client/src/api.ts#feed");
  assert.deepEqual(exact,
    { nodeId: "client/src/api.ts#feed", remapped: false });
  const gone = resolveLiveNodeId(index, "client/src/gone.ts#nope");
  assert.equal(gone.remapped, false);
});

test("client group mapping counts armed inside/outside/missing", () => {
  const mapping = clientGroupMapping(index, new Set([
    "client/src/api.ts#feed",
    "server/src/routes/feed.ts#route:GET /feed",
    "client/src/old.ts#stale",
  ]));
  assert.equal(mapping.groupMembers, 3);
  assert.equal(mapping.armedInGroup, 1);
  assert.deepEqual(mapping.armedMissingFromIndex,
    ["client/src/old.ts#stale"]);
  assert.equal(mapping.armedOutsideGroup.length, 1);
});

test("arming plan replaces ours, skips user, adds fresh", () => {
  const targets = [
    { locationKey: "a:1", id: "fresh" },
    { locationKey: "b:2", id: "ours-leftover" },
    { locationKey: "c:3", id: "user-bp" },
    { locationKey: "d:4", id: "mixed" },
  ];
  const plan = planArming(targets, [
    { locationKey: "b:2", logMessage: armedLogMessage("x#y") },
    { locationKey: "c:3", logMessage: undefined },
    { locationKey: "d:4", logMessage: armedLogMessage("x#z") },
    { locationKey: "d:4", logMessage: "user log {x}" },
  ]);
  assert.deepEqual(plan.add.map((t) => t.id), ["fresh"]);
  assert.deepEqual(plan.replace.map((t) => t.id), ["ours-leftover"]);
  assert.deepEqual(plan.skippedUser.map((t) => t.id),
    ["user-bp", "mixed"]);
  assert.equal(isArmedLogMessage(armedLogMessage("a#b")), true);
  assert.equal(isArmedLogMessage("hello"), false);
  assert.equal(isArmedLogMessage(undefined), false);
});

test("format diagnostics carries hits, logpoints, webview ack", () => {
  const blob = formatDiagnostics({
    extensionVersion: "0.1.0",
    generatedAt: "2027-01-02T15:00:00.000Z",
    settings: { highlightDurationMs: 600, visualDebugger: true },
    live: {
      backend: { running: true, note: "37/89 nodes armed" },
      frontend: { running: true, note: "76 client node(s) armed" },
    },
    armedCounts: { backend: "37/89", frontend: "76" },
    indexNodes: 163, indexWires: 121, indexRefreshes: 4,
    clientGroup: clientGroupMapping(
      index, new Set(["client/src/api.ts#feed"])),
    logpointSummary: "armable=76 added=76 replaced-ours=0 " +
      "skipped-user-breakpoint=0 logpoints-present=76 armed=76",
    hits: [{
      atMillis: 0, side: "frontend",
      nodeId: "client/src/api.ts#feed", knownInIndex: true,
    }],
    droppedByCooldown: 3,
    errors: ["boom /home/semy/x"],
    webviews: [{
      mode: "edition", scope: "app", settingsOpen: false,
      highlightDurationMs: 600, liveRunning: true, scrubIndex: null,
      viewport: "1200x800", hidden: false, renderCount: 42,
      ackCount: 5, indexNodes: 163, indexWires: 121,
      timelineTotal: 12, timelineBySide: { backend: 12 },
      liveHitTotal: 12, liveHitNodes: 3, unknownHitIds: [],
      litEntries: [], flashMounts: 9,
      flashMountLatest: "group:server#12",
      visibleDisplays: [{
        id: "group:client", name: "client", kind: "group",
        members: 117, lit: false, litSeq: -1,
        memberSample: ["client/src/api.ts#feed"],
      }],
      errors: [],
    }],
    roots: ["/home/semy/dev"],
  });
  assert.match(blob, /extension version: 0\.1\.0/);
  assert.match(blob, /frontend logpoints: armable=76 added=76/);
  assert.match(blob, /flash overlay mounts=9/);
  assert.match(blob, /group:client "client" group members=117 lit=false/);
  assert.doesNotMatch(blob, /\/home\/semy/);
  const summary = summarizeHits([{
    atMillis: 0, side: "frontend", nodeId: "x", knownInIndex: false,
    resolvedFrom: "y",
  }]);
  assert.equal(summary.remapped, 1);
  assert.equal(summary.unknown, 1);
});
