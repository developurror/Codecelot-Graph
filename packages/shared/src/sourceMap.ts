// Minimal source map reader for live lighting on compiled output.
// Only what breakpoints need: given an original (TypeScript) line,
// find the generated (dist JS) line. VLQ mappings decoded by hand;
// no dependency for one lookup.

export interface SourceMapData {
  version?: number;
  sources?: string[];
  sourceRoot?: string;
  names?: string[];
  mappings?: string;
  file?: string;
}

export interface DecodedSourceMap {
  sources: string[];
  // Per generated line (0-based): segments sorted by column.
  lines: Array<Array<{
    column: number;
    sourceIndex: number;
    originalLine: number;
    originalColumn: number;
  }>>;
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_VALUES = new Map([...BASE64].map((ch, i) => [ch, i]));

// Decode one VLQ value starting at offset; returns value + next
// offset. Arithmetic (not bitwise) accumulation with an explicit
// ceiling: bitwise shifts wrap past 32 bits, so a hostile mapping
// could overflow into a small or negative position that still
// looked plausible. Values past the ceiling are rejected, and
// the caller rejects any accumulated position that goes negative.
const MAX_VLQ_VALUE = 2 ** 31 - 1;
function decodeVlq(text: string, offset: number): [number, number] {
  let result = 0;
  let shift = 0;
  let index = offset;
  for (;;) {
    const digit = BASE64_VALUES.get(text[index] ?? "");
    if (digit === undefined) throw new Error("invalid source map VLQ");
    index++;
    const continuation = digit & 32;
    result += (digit & 31) * 2 ** shift;
    if (result > MAX_VLQ_VALUE * 2 + 1) {
      throw new Error("source map VLQ too large");
    }
    if (!continuation) break;
    shift += 5;
    if (shift > 35) throw new Error("source map VLQ too large");
  }
  const negative = result % 2 === 1;
  result = Math.floor(result / 2);
  if (result > MAX_VLQ_VALUE) throw new Error("source map VLQ too large");
  return [negative ? -result : result, index];
}

// Parse a source map object. Returns undefined for shapes we cannot
// trust (missing mappings/sources, broken VLQ) instead of guessing.
export function decodeSourceMap(raw: unknown): DecodedSourceMap | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const data = raw as SourceMapData;
  if (typeof data.mappings !== "string" || !Array.isArray(data.sources)
    || !data.sources.every((source) => typeof source === "string")) {
    return undefined;
  }
  const lines: DecodedSourceMap["lines"] = [];
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  try {
    for (const lineText of data.mappings.split(";")) {
      const segments: DecodedSourceMap["lines"][number] = [];
      let column = 0;
      if (lineText) {
        for (const segmentText of lineText.split(",")) {
          if (!segmentText) continue;
          let offset = 0;
          let value: number;
          [value, offset] = decodeVlq(segmentText, offset);
          column += value;
          // Positions are absolute after delta accumulation; a
          // negative column/line/index is a corrupt map, and
          // arming a breakpoint from it would guess. Reject the
          // whole map instead.
          if (column < 0) throw new Error("negative source map column");
          if (offset >= segmentText.length) continue; // unmapped segment
          [value, offset] = decodeVlq(segmentText, offset);
          sourceIndex += value;
          [value, offset] = decodeVlq(segmentText, offset);
          originalLine += value;
          [value, offset] = decodeVlq(segmentText, offset);
          originalColumn += value;
          if (sourceIndex < 0 || sourceIndex >= data.sources.length
            || originalLine < 0 || originalColumn < 0) {
            throw new Error("negative source map position");
          }
          segments.push({
            column, sourceIndex, originalLine, originalColumn,
          });
        }
      }
      lines.push(segments);
    }
  } catch {
    return undefined;
  }
  return { sources: data.sources.map(String), lines };
}

// Generated position for an original line (both 0-based). Body lines
// that are only a brace often have no mapping, so search a few
// original lines forward for the first mapped statement.
export function generatedPositionFor(
  map: DecodedSourceMap,
  originalLine: number,
  searchForwardLines = 3,
  sourceIndex?: number,
): { line: number; column: number } | undefined {
  for (let wanted = originalLine;
    wanted <= originalLine + searchForwardLines; wanted++) {
    let best: { line: number; column: number } | undefined;
    for (let line = 0; line < map.lines.length; line++) {
      for (const segment of map.lines[line]) {
        if (segment.originalLine !== wanted) continue;
        if (sourceIndex !== undefined
          && segment.sourceIndex !== sourceIndex) continue;
        if (!best || line < best.line
          || (line === best.line && segment.column < best.column)) {
          best = { line, column: segment.column };
        }
      }
    }
    if (best) return best;
  }
  return undefined;
}

// Which source entry corresponds to a workspace file? Suffix match
// on path segments, extension-insensitive stem as a fallback.
export function sourceIndexForFile(
  map: DecodedSourceMap,
  workspaceFile: string,
): number | undefined {
  const target = workspaceFile.replace(/^\//, "");
  const stem = (path: string) =>
    path.replace(/\.(mjs|cjs|js|jsx|ts|tsx|vue)$/, "");
  let stemMatch: number | undefined;
  for (let i = 0; i < map.sources.length; i++) {
    const source = map.sources[i].replace(/\\/g, "/")
      .replace(/^(\.\.\/|\.\/)+/, "");
    if (source === target || source.endsWith(`/${target}`)
      || target.endsWith(`/${source}`)) return i;
    if (stem(source) === stem(target)
      || stem(source).endsWith(`/${stem(target)}`)) stemMatch = i;
  }
  return stemMatch;
}

// Inline map from a script's sourceMapURL data URI, when present.
export function decodeInlineSourceMap(
  sourceMapUrl: string | undefined,
): DecodedSourceMap | undefined {
  if (!sourceMapUrl?.startsWith("data:")) return undefined;
  const comma = sourceMapUrl.indexOf(",");
  if (comma === -1) return undefined;
  const meta = sourceMapUrl.slice(0, comma);
  const payload = sourceMapUrl.slice(comma + 1);
  try {
    const text = /;base64$/i.test(meta)
      ? Buffer.from(payload, "base64").toString("utf8")
      : decodeURIComponent(payload);
    return decodeSourceMap(JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}
