// Mapping VS Code's own debugger onto graph nodes. Pure helpers:
// DAP message shapes in, node ids and tracked values out. The host
// owns the stable vscode.debug API calls; see docs/VSCODE_DEBUGGER.md.

import type { GraphIndex, GraphNode } from "./types.js";
import { sanitizeTrackedValues } from "./timeline.js";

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

// Node containing a workspace-relative file/line, smallest range
// wins so a nested handler beats its outer function.
export function nodeAtLocation(
  index: GraphIndex, file: string, line: number,
): GraphNode | undefined {
  const normalized = file.replace(/\\/g, "/");
  let best: GraphNode | undefined;
  for (const node of index.nodes) {
    if (node.range.file !== normalized) continue;
    if (line < node.range.startLine || line > node.range.endLine) continue;
    if (!best
      || node.range.endLine - node.range.startLine
        < best.range.endLine - best.range.startLine) {
      best = node;
    }
  }
  return best;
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
    const relative = toWorkspacePath(path);
    if (!relative) continue;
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
