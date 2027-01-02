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
  // Changed line ranges only: context lines around a hunk are not
  // changes and never mark a node.
  ranges: ChangedRange[];
  // Working-tree line numbers that were added, and the working-tree
  // position each removed line sat at. Node counts come from these.
  addedLines: number[];
  removedAtLines: number[];
  status?: "modified" | "added" | "deleted" | "renamed" | "binary";
  oldFile?: string; // previous path for renames and deletions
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

// Clean a path from a ---/+++ header: strip the a/ b/ prefix, any
// tab-separated timestamp, and surrounding quotes.
function headerPath(raw: string): string {
  let path = raw.split("\t")[0].trim();
  if (path.startsWith('"') && path.endsWith('"') && path.length >= 2) {
    path = unquoteGitPath(path.slice(1, -1));
  }
  return path.replace(/^[ab]\//, "");
}

// rename from/to and copy from/to paths carry no a/ b/ prefix:
// stripping one would turn a real folder named a/ (or b/) into
// a different file. Only C-quoting is undone here.
function renamePath(raw: string): string {
  const path = raw.trim();
  if (path.startsWith('"') && path.endsWith('"') && path.length >= 2) {
    return unquoteGitPath(path.slice(1, -1));
  }
  return path;
}

// Paths from a "diff --git a/<old> b/<new>" line. Only needed
// when no ---/+++ headers follow (mode-only changes, pure
// renames, binary files). Quoted paths parse exactly; unquoted
// paths with spaces are ambiguous, so prefer the split where
// both sides agree (the mode-only case), else the first " b/".
function diffGitPaths(line: string): [string, string] | undefined {
  const rest = line.slice("diff --git ".length).trim();
  const quoted = rest.match(/^"((?:[^"\\]|\\.)*)"\s+"((?:[^"\\]|\\.)*)"$/);
  if (quoted) {
    return [
      unquoteGitPath(quoted[1]).replace(/^a\//, ""),
      unquoteGitPath(quoted[2]).replace(/^b\//, ""),
    ];
  }
  if (!rest.startsWith("a/")) return undefined;
  const splits: Array<[string, string]> = [];
  for (let at = rest.indexOf(" b/"); at >= 0;
    at = rest.indexOf(" b/", at + 1)) {
    splits.push([rest.slice(2, at), rest.slice(at + 3)]);
  }
  if (!splits.length) return undefined;
  return splits.find(([oldPath, newPath]) => oldPath === newPath)
    ?? splits[0];
}

// "Binary files a/<old> and b/<new> differ": the paths may
// themselves contain " and ", so anchor on the " and b/" (or
// " and /dev/null") separator instead of the first " and ".
function binaryPaths(line: string): [string, string] | undefined {
  const match = line.match(/^Binary files (.+) differ$/);
  if (!match) return undefined;
  const body = match[1];
  const quoted = body.match(
    /^"((?:[^"\\]|\\.)*)" and (?:"((?:[^"\\]|\\.)*)"|(\/dev\/null))$/);
  if (quoted) {
    return [
      unquoteGitPath(quoted[1]).replace(/^a\//, ""),
      quoted[3] ?? unquoteGitPath(quoted[2]).replace(/^b\//, ""),
    ];
  }
  if (body.endsWith(" and /dev/null")) {
    const oldRaw = body.slice(0, -" and /dev/null".length);
    return [oldRaw.replace(/^a\//, ""), "/dev/null"];
  }
  const splits: Array<[string, string]> = [];
  for (let at = body.indexOf(" and b/"); at >= 0;
    at = body.indexOf(" and b/", at + 1)) {
    splits.push([
      body.slice(0, at).replace(/^a\//, ""),
      body.slice(at + " and b/".length),
    ]);
  }
  if (!splits.length) return undefined;
  // A modified binary keeps its path, so equal sides identify
  // the real separator even when the path contains " and b/".
  return splits.find(([oldPath, newPath]) => oldPath === newPath)
    ?? splits[0];
}

// Git C-quotes paths with special bytes: "b/src/caf\303\251.ts"
// is UTF-8 bytes in octal. Decode escapes to bytes, then UTF-8.
function unquoteGitPath(text: string): string {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  const simple: Record<string, number> = {
    n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, "\\": 92, '"': 34,
  };
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "\\") {
      for (const byte of encoder.encode(text[i])) bytes.push(byte);
      continue;
    }
    const octal = text.slice(i + 1).match(/^[0-7]{1,3}/);
    if (octal) {
      bytes.push(parseInt(octal[0], 8) & 0xff);
      i += octal[0].length;
    } else if (text[i + 1] !== undefined && text[i + 1] in simple) {
      bytes.push(simple[text[i + 1]]);
      i++;
    } else if (text[i + 1] !== undefined) {
      for (const byte of encoder.encode(text[i + 1])) bytes.push(byte);
      i++;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

// Parse one `git diff` output (unified format) into per-file diffs.
// Hunk line counts are tracked, so content lines that look like
// headers (an added line reading "+++ not a header") stay content.
// Deleted, renamed, and binary files produce entries too.
export function parseUnifiedDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  let current: FileDiff | undefined;
  let oldPath: string | undefined;
  let newPath: string | undefined;
  let renameFrom: string | undefined;
  let renameTo: string | undefined;
  let newLine = 0;
  let remainingOld = 0;
  let remainingNew = 0;

  const finishFile = () => {
    if (!current) return;
    // Ranges come from changed lines only, merged when touching.
    const changed = [
      ...current.addedLines,
      ...current.removedAtLines,
    ].sort((a, b) => a - b);
    current.ranges = mergeRanges(changed.map((line) => ({
      startLine: line, endLine: line,
    })));
    if (renameFrom && renameTo && renameFrom !== renameTo) {
      current.status = current.status === "binary" ? "binary" : "renamed";
      current.oldFile = renameFrom;
      current.file = renameTo;
    }
    files.push(current);
    current = undefined;
  };

  const startFile = (gitLine?: string) => {
    finishFile();
    oldPath = undefined;
    newPath = undefined;
    renameFrom = undefined;
    renameTo = undefined;
    remainingOld = 0;
    remainingNew = 0;
    current = {
      file: "", added: 0, removed: 0, untracked: false,
      ranges: [], addedLines: [], removedAtLines: [], status: "modified",
    };
    // Seed from the diff --git line so entries with no ---/+++
    // headers (mode-only, pure rename, binary) still name their
    // file; ---/+++ and rename lines refine it below.
    const paths = gitLine ? diffGitPaths(gitLine) : undefined;
    if (paths) {
      [oldPath, newPath] = paths;
      current.file = newPath;
      if (oldPath !== newPath) current.oldFile = oldPath;
    }
  };

  const allLines = text.split("\n");
  for (let lineIndex = 0; lineIndex < allLines.length; lineIndex++) {
    // CRLF diffs: the \r is the line ending, never path content.
    const line = allLines[lineIndex].endsWith("\r")
      ? allLines[lineIndex].slice(0, -1) : allLines[lineIndex];
    // Hunk content always starts with +, -, space, or \. A line
    // starting otherwise ends a malformed/short hunk instead of
    // swallowing the next file header as context.
    const inHunk = (remainingOld > 0 || remainingNew > 0)
      && (line === "" || "+- \\".includes(line[0]));
    if (inHunk && current) {
      // Inside a hunk every line is content, even header-shaped.
      if (line.startsWith("+")) {
        current.added++;
        current.addedLines.push(newLine);
        newLine++;
        remainingNew--;
      } else if (line.startsWith("-")) {
        current.removed++;
        current.removedAtLines.push(Math.max(1, newLine));
        remainingOld--;
      } else if (line.startsWith("\\")) {
        // "\ No newline at end of file" carries no line of its own.
        continue;
      } else {
        // Context line (leading space, or an empty line git emits
        // for a blank context line in some configurations).
        newLine++;
        remainingOld--;
        remainingNew--;
      }
      continue;
    }
    if (line.startsWith("diff --git ")) {
      startFile(line);
      continue;
    }
    if (!current) {
      // A diff without the git header (plain unified): --- starts it.
      if (line.startsWith("--- ")) startFile();
      else continue;
    }
    const file = current as FileDiff;
    if (line.startsWith("rename from ")) {
      renameFrom = renamePath(line.slice("rename from ".length));
      continue;
    }
    if (line.startsWith("rename to ")) {
      renameTo = renamePath(line.slice("rename to ".length));
      continue;
    }
    if (line.startsWith("copy from ")) {
      renameFrom = renamePath(line.slice("copy from ".length));
      continue;
    }
    if (line.startsWith("copy to ")) {
      renameTo = renamePath(line.slice("copy to ".length));
      continue;
    }
    if (line.startsWith("new file")) {
      file.status = "added";
      continue;
    }
    if (line.startsWith("deleted file")) {
      file.status = "deleted";
      continue;
    }
    if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
      file.status = "binary";
      const binary = binaryPaths(line);
      if (binary) {
        if (binary[1] !== "/dev/null") file.file = binary[1];
        else if (binary[0] !== "/dev/null") file.file = binary[0];
        if (binary[0] !== "/dev/null" && binary[0] !== file.file) {
          file.oldFile = binary[0];
        }
      }
      continue;
    }
    if (line.startsWith("--- ")) {
      oldPath = headerPath(line.slice(4));
      continue;
    }
    if (line.startsWith("+++ ")) {
      newPath = headerPath(line.slice(4));
      if (newPath === "/dev/null") {
        // Deleted file: the entry carries the old path and the
        // removed lines that follow in the hunk.
        file.file = oldPath ?? "";
        file.oldFile = oldPath;
        if (file.status === "modified") file.status = "deleted";
      } else {
        file.file = newPath;
        if (oldPath && oldPath !== "/dev/null" && oldPath !== newPath
          && file.status === "modified") {
          file.oldFile = oldPath;
        }
        if (oldPath === "/dev/null") file.status = "added";
      }
      continue;
    }
    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      // Clamp counts to lines actually left: a corrupt or hostile
      // @@ -1,999999999 +1,999999999 @@ must not make the parser
      // treat the rest of the output as hunk content forever.
      const linesLeft = allLines.length - lineIndex - 1;
      remainingOld = Math.min(
        hunk[2] === undefined ? 1 : Number(hunk[2]), linesLeft);
      remainingNew = Math.min(
        hunk[4] === undefined ? 1 : Number(hunk[4]), linesLeft);
      newLine = Number(hunk[3]);
      if (remainingNew === 0) newLine = Math.max(1, newLine);
      continue;
    }
  }
  finishFile();
  return files.filter((file) => file.file !== "");
}

// A whole untracked file counts as added lines.
export function untrackedFileDiff(file: string, lineCount: number): FileDiff {
  return {
    file,
    added: lineCount,
    removed: 0,
    untracked: true,
    status: "added",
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
      byFile.set(diff.file, {
        ...diff,
        ranges: [...diff.ranges],
        addedLines: [...diff.addedLines],
        removedAtLines: [...diff.removedAtLines],
      });
      continue;
    }
    existing.added += diff.added;
    existing.removed += diff.removed;
    existing.untracked = existing.untracked && diff.untracked;
    existing.ranges.push(...diff.ranges);
    existing.addedLines.push(...diff.addedLines);
    existing.removedAtLines.push(...diff.removedAtLines);
    if (diff.oldFile && !existing.oldFile) existing.oldFile = diff.oldFile;
    if (diff.status && diff.status !== "modified") existing.status = diff.status;
  }
  for (const diff of byFile.values()) {
    diff.ranges = mergeRanges(diff.ranges);
    // The same working-tree line added in two merged diffs
    // (staged plus unstaged in a repo with no commits) is one
    // added line, not two.
    diff.addedLines = [...new Set(diff.addedLines)].sort((a, b) => a - b);
    if (diff.addedLines.length && diff.added > diff.addedLines.length) {
      diff.added = diff.addedLines.length;
    }
    diff.removedAtLines.sort((a, b) => a - b);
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

// Count sorted line numbers inside [startLine, endLine] by binary
// search, so mapping stays fast on large diffs and indexes.
function countInRange(sorted: number[], startLine: number, endLine: number): number {
  const lowerBound = (value: number) => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] < value) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return lowerBound(endLine + 1) - lowerBound(startLine);
}

// Map file diffs onto nodes: a node changed when an added or
// removed line falls inside its range. Context lines never count.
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
    // Ranges are sorted and merged; binary-search the first range
    // that could overlap instead of scanning every range per node.
    let lo = 0;
    let hi = diff.ranges.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (diff.ranges[mid].endLine < startLine) lo = mid + 1;
      else hi = mid;
    }
    const ranges: ChangedRange[] = [];
    for (let i = lo; i < diff.ranges.length; i++) {
      const range = diff.ranges[i];
      if (range.startLine > endLine) break;
      ranges.push({
        startLine: Math.max(range.startLine, startLine),
        endLine: Math.min(range.endLine, endLine),
      });
    }
    const added = countInRange(diff.addedLines, startLine, endLine);
    const removed = countInRange(diff.removedAtLines, startLine, endLine);
    nodes[node.id] = {
      nodeId: node.id,
      file: node.range.file,
      changed: added + removed > 0,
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

export interface MemberDiffSummary {
  changedNodeIds: string[];
  // Changed files among the members, whether or not any node
  // overlaps the changed lines.
  changedFiles: Array<Omit<FileDiff, "addedLines" | "removedAtLines">>;
  // Changed files whose lines fall outside every indexed node
  // (comment-only, imports, top-level wiring): the file changed
  // even though no node did, and summaries must say so.
  fileLevelOnlyFiles: Array<Omit<FileDiff, "addedLines" | "removedAtLines">>;
}

// Honest aggregate for a file/group selection: node overlaps
// plus file-level changes. "Nothing changed inside" is only
// true when both lists are empty.
export function memberDiffSummary(
  diff: DiffState | undefined,
  members: Array<{ id: string; range: { file: string } }>,
): MemberDiffSummary {
  if (!diff) {
    return { changedNodeIds: [], changedFiles: [], fileLevelOnlyFiles: [] };
  }
  const changedNodeIds = members
    .filter((member) => diff.nodes[member.id]?.changed)
    .map((member) => member.id);
  const changedNodeFiles = new Set(members
    .filter((member) => diff.nodes[member.id]?.changed)
    .map((member) => member.range.file));
  const memberFiles = new Set(members.map((member) => member.range.file));
  const changedFiles = diff.files.filter(
    (file) => memberFiles.has(file.file)
      && (file.added + file.removed > 0 || file.status !== "modified"
        || file.untracked));
  return {
    changedNodeIds,
    changedFiles,
    fileLevelOnlyFiles: changedFiles.filter(
      (file) => !changedNodeFiles.has(file.file)),
  };
}
