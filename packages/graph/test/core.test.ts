// Specs for the indexer and probe, run against small inline fixtures.
// These are the minimum acceptance checks for steps 2 and 5.

import assert from "node:assert/strict";
import test from "node:test";
import { indexFiles } from "../../shared/src/indexer.ts";
import { parseMockValue, runProbe } from "../../shared/src/probe.ts";

const files = [
  {
    path: "src/colours.ts",
    text: `export interface Colour { name: string; hue: number }
export function sortColours(colours: Colour[]) {
  return [...colours].sort((a, b) => a.hue - b.hue);
}`,
  },
  {
    path: "src/export.ts",
    text: `import { sortColours } from "./colours.ts";
export async function exportPalette(paletteId: string, colours: Colour[], format: 'json' | 'css', includeNames: boolean) {
  const sorted = sortColours(colours);
  return sorted.map((colour) => colour.name).join(",");
}`,
  },
  {
    path: "src/PaletteCard.tsx",
    text: `import { exportPalette } from "./export.ts";
export function PaletteCard() {
  return <button onClick={() => exportPalette("pal_1", [], "json", true)}>Export</button>;
}`,
  },
];

test("index finds blocks, wires, entry points, external callers", () => {
  const index = indexFiles(files);
  const names = index.nodes.map((node) => node.name);
  assert.ok(names.includes("exportPalette"));
  assert.ok(names.includes("sortColours"));
  assert.ok(names.includes("User action"));
  const entry = index.nodes.find((node) => node.name === "exportPalette");
  assert.equal(entry?.entryPoint, true);
  assert.deepEqual(entry?.inputs.map((input) => input.name),
    ["paletteId", "colours", "format", "includeNames"]);
  assert.equal(entry?.inputs[0].typeText, "string");
  const wire = index.wires.find((candidate) =>
    candidate.fromId.endsWith("#exportPalette") &&
    candidate.toId.endsWith("#sortColours"));
  assert.equal(wire?.confidence, "resolved");
});

test("mock values parse by type", () => {
  assert.equal(parseMockValue("true", "boolean"), true);
  assert.equal(parseMockValue("42", "number"), 42);
  assert.deepEqual(parseMockValue("[red, teal]", "Colour[]"), ["red", "teal"]);
  assert.equal(parseMockValue("json", "'json' | 'css'"), "json");
});

test("probe runs the chain and records values per node", async () => {
  const index = indexFiles(files);
  const entry = index.nodes.find((node) => node.name === "exportPalette");
  assert.ok(entry);
  const result = await runProbe(files, index, entry.id, {
    paletteId: "pal_42",
    colours: '[{"name":"red","hue":0},{"name":"teal","hue":180}]',
    format: "json",
    includeNames: "true",
  });
  assert.equal(result.errorText, undefined);
  assert.equal(result.returnText, "red,teal");
  const sort = result.results.find((entryResult) =>
    entryResult.nodeId.endsWith("#sortColours"));
  assert.equal(sort?.status, "ok");
  assert.equal(sort?.callCount, 1);
});
