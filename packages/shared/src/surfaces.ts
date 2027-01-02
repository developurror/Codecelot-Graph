// Visualizing VS Code's own surfaces on the graph: diagnostics
// from language servers, Git SCM state, LSP semantic calls.
// Pure mapping helpers; the host owns the stable API calls.
// See docs/VSCODE_SURFACES.md.

import type { GraphIndex, GraphNode } from "./types.js";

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

export interface NodeDiagnostics {
  errors: number;
  warnings: number;
}

// Diagnostics grouped by containing node. Severity follows
// vscode.DiagnosticSeverity: 0 error, 1 warning, 2 info, 3 hint;
// info/hint are not badged.
export function diagnosticCountsByNode(
  index: GraphIndex,
  diagnostics: { file: string; line: number; severity: number }[],
): Record<string, NodeDiagnostics> {
  const counts: Record<string, NodeDiagnostics> = {};
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity > 1) continue;
    const node = nodeAtLocation(index, diagnostic.file, diagnostic.line);
    if (!node) continue;
    const entry = counts[node.id] ?? { errors: 0, warnings: 0 };
    if (diagnostic.severity === 0) entry.errors++;
    else entry.warnings++;
    counts[node.id] = entry;
  }
  return counts;
}

export interface ScmSummary {
  branch?: string;
  changedFiles: number;
  stagedFiles: number;
}

// One-line SCM summary for the Diff tab, from the Git extension
// API state. Undefined when no repository is known.
export function scmSummaryText(summary: ScmSummary | undefined): string {
  if (!summary) return "";
  const parts = [
    summary.branch ? `branch ${summary.branch}` : "detached HEAD",
    `${summary.changedFiles} changed file(s)`,
  ];
  if (summary.stagedFiles) parts.push(`${summary.stagedFiles} staged`);
  return parts.join(" · ");
}
