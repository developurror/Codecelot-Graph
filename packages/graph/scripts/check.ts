// Repeatable checks: index timing, probe, live lighting.
// Inline synthetic material only; no shipped example app.
// Run: node --experimental-strip-types scripts/check.ts

import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexFiles } from "../../shared/src/indexer.ts";
import { runProbe } from "../../shared/src/probe.ts";
import { startLive } from "../src/live.ts";

const files = [
  { path: "src/items.ts", text: `
export interface Item { name: string; code: string; priority: number; score: number }
export function sortItems(items: Item[]): Item[] {
  return [...items].sort((a, b) => a.priority - b.priority);
}` },
  { path: "src/io.ts", text: `
export function writeExportFile(fileName: string, contents: string): string {
  return fileName + contents.length;
}` },
  { path: "src/export.ts", text: `
import { sortItems } from "./items.ts";
import type { Item } from "./items.ts";
import { writeExportFile } from "./io.ts";
export type { Item };
export type ExportFormat = "csv" | "json" | "text";
export function exportReport(reportId: string, items: Item[],
    format: ExportFormat, includeNames: boolean): string {
  if (reportId.trim() === "") throw new Error("reportId must not be empty");
  if (items.length === 0) throw new Error("items must not be empty");
  const ordered = sortItems(items);
  const contents = formatReport(reportId, ordered, format, includeNames);
  writeExportFile(reportId + "." + format, contents);
  return contents;
}
function formatReport(reportId: string, items: Item[],
    format: ExportFormat, includeNames: boolean): string {
  const lines = items.map((item) =>
    includeNames ? item.name + "," + item.code : item.code);
  return lines.join("\\n") + "\\n";
}` },
];

const indexStart = performance.now();
const index = indexFiles(files);
const indexMillis = performance.now() - indexStart;
console.log(`index: ${files.length} files, ${index.nodes.length} nodes, ` +
  `${index.wires.length} wires, ${indexMillis.toFixed(2)}ms`);

const entry = index.nodes.find((node) => node.name === "exportReport");
if (!entry) throw new Error("exportReport not indexed");
const probeStart = performance.now();
const probe = await runProbe(files, index, entry.id, {
  reportId: "rep_42",
  items: JSON.stringify([
    { name: "zeta", code: "Z-600", priority: 1, score: 70 },
    { name: "delta", code: "D-400", priority: 3, score: 60 },
    { name: "epsilon", code: "E-500", priority: 2, score: 40 },
  ]),
  format: "csv",
  includeNames: "true",
});
console.log(`probe: ${(performance.now() - probeStart).toFixed(2)}ms total`);
console.log(`probe return: ${probe.returnText ?? probe.errorText}`);
for (const result of probe.results) {
  console.log(`  ${result.nodeId} ${result.status} calls=${result.callCount} ` +
    `self=${result.selfMillis.toFixed(2)}ms value=${result.valueText ?? result.errorText}`);
}

// Live: write the inline material to a temp folder and run it under
// the inspector, collecting lit nodes.
const tempDir = mkdtempSync(join(tmpdir(), "codecelot-graph-check-"));
mkdirSync(join(tempDir, "src"), { recursive: true });
mkdirSync(join(tempDir, "scripts"), { recursive: true });
for (const file of files) writeFileSync(join(tempDir, file.path), file.text);
writeFileSync(join(tempDir, "scripts", "demo.ts"), `
import { exportReport } from "../src/export.ts";
console.log(exportReport("demo", [
  { name: "alpha", code: "A-100", priority: 1, score: 85 },
], "csv", true));
`);
const lit: string[] = [];
await new Promise<void>((resolve) => {
  const session = startLive("node scripts/demo.ts", tempDir, index,
    (nodeId) => lit.push(nodeId),
    (running, note) => {
      console.log(`live state: running=${running} ${note}`);
      if (!running) resolve();
    });
  setTimeout(() => { session.stop(); resolve(); }, 8000);
});
console.log(`live lit nodes: ${lit.join(", ") || "(none)"}`);
