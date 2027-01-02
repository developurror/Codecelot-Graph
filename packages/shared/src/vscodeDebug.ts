// Mapping VS Code's own debugger onto graph nodes. Pure helpers:
// DAP message shapes in, node ids and tracked values out. The host
// owns the stable vscode.debug API calls; see docs/VSCODE_DEBUGGER.md.

import type { GraphIndex, GraphNode } from "./types.js";
import { sanitizeTrackedValues } from "./timeline.ts";
import { nodeAtLocation } from "./surfaces.ts";
import { viteScriptMatchesFile } from "./browserLive.ts";

export { nodeAtLocation } from "./surfaces.ts";

export interface DapStackFrame {
  id?: number;
  name?: string;
  source?: { path?: string; name?: string };
  line?: number;
  column?: number;
}

// A DAP stopped event from the adapter tracker, or undefined for
// every other message.
export function parseStoppedEvent(message: unknown):
  { threadId: number; reason: string } | undefined {
  if (!message || typeof message !== "object") return undefined;
  const record = message as Record<string, unknown>;
  if (record.type !== "event" || record.event !== "stopped") return undefined;
  const body = record.body as Record<string, unknown> | undefined;
  const threadId = body?.threadId;
  if (typeof threadId !== "number") return undefined;
  return {
    threadId,
    reason: typeof body?.reason === "string" ? body.reason : "stopped",
  };
}

// Stack frames mapped to nodes, top frame first, duplicates and
// frames outside the workspace dropped.
export function stackFrameNodes(
  index: GraphIndex,
  frames: DapStackFrame[],
  toWorkspacePath: (absolutePath: string) => string | undefined,
): { node: GraphNode; frame: DapStackFrame }[] {
  const out: { node: GraphNode; frame: DapStackFrame }[] = [];
  const seen = new Set<string>();
  for (const frame of frames) {
    const path = frame.source?.path;
    if (!path || frame.line === undefined) continue;
    let relative = toWorkspacePath(path);
    if (!relative) {
      // Browser frames js-debug could not source-map back to disk
      // arrive as served URLs (Vite module paths, .vue script
      // blocks). Segment-suffix matching finds the workspace file;
      // the line then only maps when it lands inside a node, so a
      // compiled line outside every node stays honestly unmapped.
      const files = [...new Set(index.nodes.map((n) => n.range.file))];
      relative = files.find((file) => viteScriptMatchesFile(path, file));
      if (!relative) continue;
    }
    const node = nodeAtLocation(index, relative, frame.line);
    if (!node || seen.has(node.id)) continue;
    seen.add(node.id);
    out.push({ node, frame });
  }
  return out;
}

// Editor breakpoints grouped by containing node id.
export function breakpointCountsByNode(
  index: GraphIndex,
  breakpoints: { file: string; line: number; enabled: boolean }[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const breakpoint of breakpoints) {
    if (!breakpoint.enabled) continue;
    const node = nodeAtLocation(index, breakpoint.file, breakpoint.line);
    if (node) counts[node.id] = (counts[node.id] ?? 0) + 1;
  }
  return counts;
}

// DAP variables response to tracked values: primitives as text,
// objects by their adapter description, capped and redacted.
export function dapVariablesToValues(
  variables: { name?: string; value?: string; type?: string }[],
): Record<string, string> | undefined {
  const raw: Record<string, unknown> = {};
  for (const variable of variables) {
    if (!variable.name || variable.value === undefined) continue;
    raw[variable.name] = variable.value;
  }
  return sanitizeTrackedValues(raw);
}
