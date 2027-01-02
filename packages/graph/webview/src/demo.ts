// Demo data for previewing outside VS Code (plain browser / vite dev).
// It mirrors a report app's export chain: one entry, callees, one external.
import type { DiffState, GraphIndex, ProbeResult } from "../../../shared/src/types";
import { callOrder } from "./layout";

export const demoIndex: GraphIndex = {
  filesScanned: 6,
  indexMillis: 42,
  nodes: [
    {
      id: "exportReport",
      name: "exportReport",
      kind: "route",
      range: { file: "src/export.ts", startLine: 12, endLine: 38 },
      entryPoint: true,
      inputs: [
        {
          name: "report",
          typeText: "Report",
          mockTemplate: JSON.stringify(
            { id: 0, title: "", colors: [], createdAt: "2027-01-01T00:00:00.000Z" },
            null, 2),
          mockNote: "Report from src/types.ts",
        },
        { name: "format", typeText: "string" },
        { name: "minify", typeText: "boolean" },
      ],
      sideEffects: [],
      confidence: "resolved",
    },
    {
      id: "validateReport",
      name: "validateReport",
      kind: "function",
      range: { file: "src/validate.ts", startLine: 4, endLine: 29 },
      entryPoint: false,
      inputs: [{ name: "report", typeText: "Report" }],
      sideEffects: [],
      confidence: "resolved",
    },
    {
      id: "normalizeItems",
      name: "normalizeItems",
      kind: "function",
      range: { file: "src/colors.ts", startLine: 18, endLine: 47 },
      entryPoint: false,
      inputs: [
        { name: "colors", typeText: "string[]" },
        { name: "count", typeText: "number" },
      ],
      sideEffects: [],
      confidence: "resolved",
    },
    {
      id: "buildCssVariables",
      name: "buildCssVariables",
      kind: "function",
      range: { file: "src/css.ts", startLine: 7, endLine: 33 },
      entryPoint: false,
      inputs: [
        { name: "colors", typeText: "Color[]" },
        { name: "minify", typeText: "boolean" },
      ],
      sideEffects: [],
      confidence: "resolved",
    },
    {
      id: "writeExportFile",
      name: "writeExportFile",
      kind: "function",
      range: { file: "src/export.ts", startLine: 44, endLine: 61 },
      entryPoint: false,
      inputs: [
        { name: "path", typeText: "string" },
        { name: "contents", typeText: "string" },
      ],
      sideEffects: ["file"],
      confidence: "resolved",
    },
    {
      id: "fetchRemoteReport",
      name: "fetchRemoteReport",
      kind: "function",
      range: { file: "src/remote.ts", startLine: 9, endLine: 26 },
      entryPoint: false,
      inputs: [{ name: "url", typeText: "string" }],
      sideEffects: ["network"],
      confidence: "guessed",
    },
    {
      id: "downloadBlob",
      name: "downloadBlob",
      kind: "external",
      range: { file: "node_modules/file-saver", startLine: 1, endLine: 1 },
      entryPoint: false,
      inputs: [{ name: "blob", typeText: "Blob" }],
      sideEffects: ["file"],
      confidence: "resolved",
    },
  ],
  wires: [
    { fromId: "exportReport", toId: "validateReport", confidence: "resolved" },
    { fromId: "exportReport", toId: "normalizeItems", confidence: "resolved" },
    { fromId: "exportReport", toId: "fetchRemoteReport", confidence: "guessed" },
    { fromId: "normalizeItems", toId: "buildCssVariables", confidence: "resolved" },
    { fromId: "buildCssVariables", toId: "writeExportFile", confidence: "resolved" },
    { fromId: "writeExportFile", toId: "downloadBlob", confidence: "resolved" },
  ],
};

export const demoBudgets: Record<string, number> = {
  exportReport: 50,
  buildCssVariables: 5,
};

// A made-up probe result so Debug/Performance cards have something to show.
export function demoProbeResult(entryNodeId: string): ProbeResult {
  const results = callOrder(demoIndex, entryNodeId).map((nodeId, i) => ({
    nodeId,
    status: "ok" as const,
    valueText: i === 0 ? '"report.css"' : `${3 + i} item(s)`,
    callCount: i === 0 ? 1 : 2 + i,
    selfMillis: Math.round((1.2 + i * 1.7) * 10) / 10,
  }));
  return { entryNodeId, results, returnText: '"report.css"' };
}

// A made-up diff so Diff mode cards have something to show in demo.
export const demoDiff: DiffState = {
  isGitRepo: true,
  files: [
    {
      file: "src/colors.ts", added: 6, removed: 2, untracked: false,
      ranges: [{ startLine: 18, endLine: 24 }],
    },
  ],
  nodes: {
    normalizeItems: {
      nodeId: "normalizeItems", file: "src/colors.ts",
      changed: true, added: 6, removed: 2,
      ranges: [{ startLine: 18, endLine: 24 }],
    },
  },
};
