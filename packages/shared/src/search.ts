// Global project search for the graph toolbar: find a file,
// function, component, route, store, external, input variable, or
// emitted event anywhere in the index and jump to it. Pure data
// in, ranked results out, so it is testable headless.

import type { GraphIndex, GraphNode } from "./types.js";

export interface SearchResult {
  // Stable key for React lists.
  key: string;
  label: string;
  // function/method/route/component/store/external/file/variable/event
  kind: string;
  detail: string; // file:line or folder
  // Node to select/reveal; file results carry only the file.
  nodeId?: string;
  file: string;
  score: number;
}

function baseName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

// Subsequence match: every query char appears in order. Returns a
// compactness bonus (tighter span scores higher), or -1 no match.
function subsequenceScore(text: string, query: string): number {
  let at = 0;
  let first = -1;
  let last = -1;
  for (const char of query) {
    const found = text.indexOf(char, at);
    if (found === -1) return -1;
    if (first === -1) first = found;
    last = found;
    at = found + 1;
  }
  const span = last - first + 1;
  return Math.max(0, 40 - (span - query.length) * 2 - first);
}

// Score one candidate label against the query. Exact, prefix, and
// substring matches outrank fuzzy subsequence matches; word-start
// hits (camelCase humps, separators) get a small boost.
export function searchScore(label: string, query: string): number {
  const text = label.toLowerCase();
  const needle = query.trim().toLowerCase();
  if (!needle) return -1;
  if (text === needle) return 1000;
  if (text.startsWith(needle)) return 800 - text.length;
  const at = text.indexOf(needle);
  if (at !== -1) {
    const before = at === 0 ? "" : label[at - 1];
    const wordStart = /[^A-Za-z0-9]/.test(before)
      || (/[a-z]/.test(before) && /[A-Z]/.test(label[at]));
    return 600 - at * 2 - text.length + (wordStart ? 60 : 0);
  }
  const fuzzy = subsequenceScore(text, needle);
  return fuzzy === -1 ? -1 : 200 + fuzzy - text.length;
}

function nodeResult(
  node: GraphNode, label: string, kind: string, score: number,
): SearchResult {
  return {
    key: `${kind}:${node.id}:${label}`,
    label,
    kind,
    detail: `${node.range.file}:${node.range.startLine}`,
    nodeId: node.id,
    file: node.range.file,
    score,
  };
}

// Ranked results across the whole index. Node names score full,
// file paths slightly less (a function named X beats a file
// containing x), input variables and emitted events a bit less
// again so the owning node still wins ties.
export function searchIndex(
  index: GraphIndex, query: string, limit = 12,
): SearchResult[] {
  const needle = query.trim();
  if (!needle) return [];
  const results: SearchResult[] = [];
  const files = new Set<string>();
  for (const node of index.nodes) {
    files.add(node.range.file);
    const nameScore = searchScore(node.name, needle);
    if (nameScore >= 0) {
      results.push(nodeResult(node, node.name, node.kind, nameScore));
    } else {
      const ownerScore = node.ownerName
        ? searchScore(`${node.ownerName}.${node.name}`, needle) : -1;
      if (ownerScore >= 0) {
        results.push(nodeResult(
          node, `${node.ownerName}.${node.name}`, node.kind, ownerScore));
      }
    }
    for (const input of node.inputs) {
      const score = searchScore(input.name, needle);
      if (score >= 0) {
        results.push(nodeResult(
          node, input.name, "variable", score - 40));
      }
    }
    for (const emitted of node.emits ?? []) {
      const score = searchScore(emitted, needle);
      if (score >= 0) {
        results.push(nodeResult(node, emitted, "event", score - 40));
      }
    }
  }
  for (const file of files) {
    const nameScore = searchScore(baseName(file), needle);
    const pathScore = searchScore(file, needle);
    const score = Math.max(
      nameScore >= 0 ? nameScore - 20 : -1,
      pathScore >= 0 ? pathScore - 60 : -1);
    if (score >= 0) {
      results.push({
        key: `file:${file}`,
        label: baseName(file),
        kind: "file",
        detail: file,
        file,
        score,
      });
    }
  }
  results.sort((a, b) =>
    b.score - a.score
    || a.label.length - b.label.length
    || a.label.localeCompare(b.label)
    || a.detail.localeCompare(b.detail));
  // One row per node+kind+label; variables with the same name on
  // many nodes keep their own rows (different detail lines).
  const seen = new Set<string>();
  const deduped = results.filter((result) => {
    if (seen.has(result.key)) return false;
    seen.add(result.key);
    return true;
  });
  return deduped.slice(0, Math.max(1, limit));
}
