// Visual diff data: parse git unified diffs and map changed lines
// onto indexed nodes. Pure functions; the host runs git and sends
// the result to the webview.

import type { GraphIndex } from "./types.js";

export interface ChangedRange {
  startLine: number; // 1-based, in the working tree file
  endLine: number;
}

export interface FileDiff {
  file: string; // workspace-relative path
  added: number;
  removed: number;
  untracked: boolean;
  ranges: ChangedRange[];
  // Working-tree line numbers that were added, and the working-tree
  // position each removed line sat at. Node counts come from these.
  addedLines: number[];
  removedAtLines: number[];
}

export interface NodeDiff {
  nodeId: string;
  file: string;
  changed: boolean;
  added: number;
  removed: number;
  ranges: ChangedRange[]; // changed ranges clipped to the node
}

export interface DiffState {
  isGitRepo: boolean;
  note?: string;
  files: Array<Omit<FileDiff, "addedLines" | "removedAtLines">>;
  nodes: Record<string, NodeDiff>;
}

// Parse one `git diff` output (unified format) into per-file diffs.
// Paths come from the +++ line, so renames report the new path.
export function parseUnifiedDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  let current: FileDiff | undefined;
  let newLine = 0;
  let inHunk = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      current = undefined;
      inHunk = false;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const path = line.slice(4).trim().replace(/^b\//, "");
      if (path === "/dev/null") {
        current = undefined;
        continue;
      }
      current = {
        file: path, added: 0, removed: 0, untracked: false,
        ranges: [], addedLines: [], removedAtLines: [],
      };
      files.push(current);
      inHunk = false;
      continue;
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (hunk && current) {
      newLine = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      current.ranges.push({
        startLine: Math.max(1, newLine),
        endLine: Math.max(1, newLine + Math.max(count, 1) - 1),
      });
      inHunk = true;
      continue;
    }
    if (!current || !inHunk) continue;
    if (line.startsWith("+")) {
      current.added++;
      current.addedLines.push(newLine);
      newLine++;
    } else if (line.startsWith("-")) {
      current.removed++;
      current.removedAtLines.push(Math.max(1, newLine));
    } else if (line.startsWith("\\")) {
      // "\ No newline at end of file" carries no line of its own.
      continue;
    } else {
      newLine++;
    }
  }
  return files;
}

// A whole untracked file counts as added lines.
export function untrackedFileDiff(file: string, lineCount: number): FileDiff {
  return {
    file,
    added: lineCount,
    removed: 0,
    untracked: true,
    ranges: lineCount > 0 ? [{ startLine: 1, endLine: lineCount }] : [],
    addedLines: Array.from({ length: lineCount }, (_unused, i) => i + 1),
    removedAtLines: [],
  };
}

// Merge diffs for the same file (staged + unstaged, or HEAD + untracked
// fallback paths) into one entry per file.
export function mergeFileDiffs(diffs: FileDiff[]): FileDiff[] {
  const byFile = new Map<string, FileDiff>();
  for (const diff of diffs) {
    const existing = byFile.get(diff.file);
    if (!existing) {
      byFile.set(diff.file, { ...diff, ranges: [...diff.ranges] });
      continue;
    }
    existing.added += diff.added;
    existing.removed += diff.removed;
    existing.untracked = existing.untracked && diff.untracked;
    existing.ranges.push(...diff.ranges);
    existing.addedLines.push(...diff.addedLines);
    existing.removedAtLines.push(...diff.removedAtLines);
  }
  for (const diff of byFile.values()) {
    diff.ranges = mergeRanges(diff.ranges);
  }
  return [...byFile.values()];
}

// Sort ranges and join overlapping or touching ones.
export function mergeRanges(ranges: ChangedRange[]): ChangedRange[] {
  const sorted = [...ranges].sort((a, b) => a.startLine - b.startLine);
  const merged: ChangedRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.startLine <= last.endLine + 1) {
      last.endLine = Math.max(last.endLine, range.endLine);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

// Map file diffs onto nodes: a node changed when a changed range
// overlaps its line range. Counts are the added/removed lines that
// fall inside the node.
export function mapDiffToNodes(
  index: GraphIndex,
  diffs: FileDiff[],
): Record<string, NodeDiff> {
  const diffByFile = new Map(diffs.map((diff) => [diff.file, diff]));
  const nodes: Record<string, NodeDiff> = {};
  for (const node of index.nodes) {
    const diff = diffByFile.get(node.range.file);
    if (!diff) {
      nodes[node.id] = {
        nodeId: node.id, file: node.range.file,
        changed: false, added: 0, removed: 0, ranges: [],
      };
      continue;
    }
    const { startLine, endLine } = node.range;
    const ranges = mergeRanges(diff.ranges
      .filter((range) => range.endLine >= startLine && range.startLine <= endLine)
      .map((range) => ({
        startLine: Math.max(range.startLine, startLine),
        endLine: Math.min(range.endLine, endLine),
      })));
    const added = diff.addedLines
      .filter((line) => line >= startLine && line <= endLine).length;
    const removed = diff.removedAtLines
      .filter((line) => line >= startLine && line <= endLine).length;
    nodes[node.id] = {
      nodeId: node.id,
      file: node.range.file,
      changed: ranges.length > 0,
      added,
      removed,
      ranges,
    };
  }
  return nodes;
}

// Assemble the state the webview renders in Diff mode.
export function buildDiffState(
  index: GraphIndex,
  diffs: FileDiff[],
  isGitRepo: boolean,
  note?: string,
): DiffState {
  return {
    isGitRepo,
    note,
    files: diffs.map(({ addedLines, removedAtLines, ...rest }) => rest),
    nodes: mapDiffToNodes(index, diffs),
  };
}
