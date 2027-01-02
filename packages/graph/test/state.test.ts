// Jan 2 live-test state/UI regressions: stuck highlights after
// Stop, connection feedback, squished card titles, wire arrow
// attach, probe browser globals.

import assert from "node:assert/strict";
import test from "node:test";
import { indexFiles } from "../../shared/src/indexer.ts";
import {
  NODE_WIDTH, cardWidthFor, wirePath, WIRE_ARROW_LENGTH,
} from "../../shared/src/layout.ts";
import {
  armedCountsFromNote, liveSideStatus, liveVisualReset,
} from "../../shared/src/liveSessions.ts";
import { runProbe } from "../../shared/src/probe.ts";

test("visual reset clears every stuck highlight field", () => {
  const reset = liveVisualReset();
  assert.equal(reset.litId, null);
  assert.equal(reset.crossWire, null);
  assert.equal(reset.highlightedId, null);
  assert.equal(reset.selectedId, null);
  assert.equal(reset.selectedDisplayId, null);
  assert.equal(reset.focusId, null);
  assert.equal(reset.multiSelected.size, 0);
  assert.equal(reset.scrubIndex, null);
  assert.equal(reset.replaying, false);
  assert.equal(reset.probeResult, undefined);
  assert.deepEqual(reset.liveHits, {});
});

test("side status: off, live armed, zero-armed warn, failed", () => {
  assert.deepEqual(
    liveSideStatus("backend", { running: false, note: "" }),
    { tone: "off", label: "backend off" });
  assert.equal(liveSideStatus("backend", {
    running: true, note: "Live: 37/89 nodes armed (37 by name)",
  }).label, "backend live · 37/89 armed");
  const zero = liveSideStatus("frontend", {
    running: true,
    note: "Live: 0/76 nodes armed (76 no matching script loaded yet)",
  });
  assert.equal(zero.tone, "warn");
  assert.match(zero.label, /0\/76 armed/);
  assert.match(zero.label, /source maps/);
  assert.equal(liveSideStatus("frontend", {
    running: false, failed: true, note: "could not reach",
  }).tone, "error");
  assert.deepEqual(armedCountsFromNote("76 client node(s) armed"),
    { armed: 76 });
  assert.equal(armedCountsFromNote("connected"), undefined);
});

test("card width counts hit/diagnostic badges beside the title", () => {
  for (const name of ["onDeleted", "loadMore", "create", "dismiss"]) {
    const plain = cardWidthFor({ name, kind: "function", entryPoint: true });
    const badged = cardWidthFor({
      name, kind: "function", entryPoint: true, badges: ["● 1"],
    });
    assert.ok(badged > plain, `${name}: badge widens card`);
    // Title room left after chrome+badges fits the name at
    // 9.2px/char: no ellipsis for common names.
    assert.ok(badged >= NODE_WIDTH);
    assert.ok(badged - (24 + 26 + 8 * 6.8 + 26 + 56 + 3 * 6.4 + 24)
      >= name.length * 9.2 - 1, `${name} title fits`);
  }
});

test("wire ends at arrow base with vertical approach", () => {
  for (const [x1, y1, x2, y2] of [
    [100, 148, 300, 360], [300, 360, 100, 148],
    [100, 148, 116, 360], [100, 200, 100, 200],
  ]) {
    const curve = wirePath(x1, y1, x2, y2);
    assert.equal(curve.tipX, x2);
    assert.equal(curve.tipY, y2);
    assert.equal(curve.endX, x2);
    assert.equal(Math.abs(curve.tipY - curve.endY), WIRE_ARROW_LENGTH);
    // Last control point shares end x: tangent is vertical, so
    // the line meets the arrow base, never the tip diagonally.
    const numbers = curve.d.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
    assert.equal(numbers.length, 8);
    assert.equal(numbers[4], curve.endX);
    assert.equal(numbers[6], curve.endX);
    assert.equal(numbers[7], curve.endY);
  }
});

test("probe has FormData/File/Blob browser globals", async () => {
  const files = [{
    path: "client/src/feed.ts",
    text: [
      "export async function loadFeed() {",
      "  const form = new FormData();",
      "  form.append('title', 'hello');",
      "  form.append('image', new File(['abc'], 'a.png',",
      "    { type: 'image/png' }));",
      "  const blob = new Blob(['xy'], { type: 'text/plain' });",
      "  const params = new URLSearchParams({ page: '1' });",
      "  return [form.get('title'), form.get('image').name,",
      "    form.get('image').size, blob.size, params.toString(),",
      "    form.has('title')].join('|');",
      "}",
    ].join("\n"),
  }];
  const index = indexFiles(files);
  const entry = index.nodes.find((node) => node.name === "loadFeed");
  assert.ok(entry);
  const result = await runProbe(files, index, entry.id, {});
  assert.equal(result.errorText, undefined, JSON.stringify(result));
  assert.equal(result.returnText, "hello|a.png|3|2|page=1|true");
});

import {
  enqueueLitEntries, litNodeIdSet, pruneLitEntries,
} from "../../shared/src/liveSessions.ts";
import { clampHighlightDurationMs } from "../../shared/src/settings.ts";

test("reload burst: every frontend hit flashes, none dropped", () => {
  const ids = Array.from({ length: 76 }, (_, i) => `client-${i}`);
  const { entries } = enqueueLitEntries([], ids, 1000, 600, 0);
  assert.equal(entries.length, 76);
  assert.equal(litNodeIdSet(entries, 1599).size, 76);
  assert.equal(litNodeIdSet(entries, 1600).size, 0);
  assert.deepEqual(
    entries.map((entry) => entry.nodeId), ids, "order preserved");
});

test("repeat hit extends expiry without duplicating", () => {
  const first = enqueueLitEntries([], ["a", "b"], 0, 600, 0);
  const again = enqueueLitEntries(
    first.entries, ["a"], 500, 600, first.nextSeq);
  assert.equal(again.entries.length, 2);
  assert.equal(litNodeIdSet(again.entries, 700).has("a"), true);
  assert.equal(litNodeIdSet(again.entries, 700).has("b"), false);
  assert.equal(pruneLitEntries(again.entries, 1100).length, 0);
  // Latest hit sorts last.
  assert.equal(again.entries[again.entries.length - 1].nodeId, "a");
});

test("highlight duration clamps to 0.1-1.0s in 0.1s steps", () => {
  assert.equal(clampHighlightDurationMs(600), 600);
  assert.equal(clampHighlightDurationMs(50), 100);
  assert.equal(clampHighlightDurationMs(5000), 1000);
  assert.equal(clampHighlightDurationMs(640), 600);
  assert.equal(clampHighlightDurationMs(650), 700);
  assert.equal(clampHighlightDurationMs("soon"), 600);
  assert.equal(clampHighlightDurationMs(Number.NaN), 600);
});
