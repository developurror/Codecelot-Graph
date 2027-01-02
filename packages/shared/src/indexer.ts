// Index JS/TS source files into graph nodes and wires.
// Heuristic parser: honest confidence labels say what was resolved or guessed.
// All scanning runs on masked text (strings, comments, regexes, and
// template literal parts blanked, offsets preserved), so code inside
// a string or comment never becomes a node or a wire. Patterns that
// need a literal path (routes, imports, HTTP calls) scan the original
// text but reject matches that start inside a non-code span.

import type { BlockInput, GraphIndex, GraphNode, GraphWire } from "./types.js";
import {
  collectDrizzleTables, collectTypeDeclarations, mockTemplateForType,
} from "./mock.ts";
import {
  columnAtOffset, consumeType, insideSpans, lineAtOffset, lineOffsetsOf,
  maskAndSpans, maskNonCode, matchingBracket, matchingBracketMasked,
  primeMaskCache, skipSpace, splitTopLevel,
  type NonCodeSpan,
} from "./lex.ts";

export interface SourceFile {
  path: string; // workspace-relative
  text: string;
}

const CONFIG = {
  // Files larger than this are skipped with a note; they are almost
  // always bundles or generated code, and they stall indexing.
  maxFileChars: 1_000_000,
  skippedSegments: new Set([
    "node_modules", ".git", ".next", ".nuxt", ".output", "coverage",
  ]),
};

const ROUTE_PATTERN = /\b(?:app|router|server|fastify|hono|instance)\.(get|post|put|patch|delete|all)\s*\(\s*['"`]([^'"`]+)['"`]/g;
const ROUTE_CHAIN_PATTERN = /\b(?:app|router|server|fastify)\.route\s*\(\s*['"`]([^'"`]+)['"`]\s*\)\s*\.(get|post|put|patch|delete|all)\s*\(/g;
const IMPORT_PATTERN = /import\s+(?:type\s+)?(?:\{([^}]+)\}|\*\s+as\s+([\p{L}_$][\p{L}\p{N}_$]*)|([\p{L}_$][\p{L}\p{N}_$]*)(?:\s*,\s*(?:\{([^}]+)\}|\*\s+as\s+([\p{L}_$][\p{L}\p{N}_$]*)))?)\s+from\s+['"`]([^'"`]+)['"`]/gu;
const REEXPORT_PATTERN = /export\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"`]([^'"`]+)['"`]/g;
const REQUIRE_PATTERN = /(?:const|let|var)\s+(\{[^{}]*\}|[\p{L}_$][\p{L}\p{N}_$]*)\s*=\s*require\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/gu;
const JSX_HANDLER_PATTERN = /on[A-Z][A-Za-z]*=\{\s*(?:\([^)]*\)\s*=>\s*)?([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:\(|\})/gu;
const STORE_PATTERN = /(?:^|\n|;)\s*(export\s+)?const\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*=\s*defineStore\s*\(/gu;
const VUE_HANDLER_PATTERN = /(?:@|v-on:)[A-Za-z][\w-]*(?:\.[A-Za-z]+)*\s*=\s*"\s*(?:\([^)]*\)\s*=>\s*)?([\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)?)\s*(?:\(|"|$)/gu;
// Client HTTP call with a literal path: api.get('/posts'), axios.post(`...`)
const HTTP_CALL_PATTERN = /\b(?:axios|api|client|http|request)\.(get|post|put|patch|delete)\s*\(\s*['"`]([^'"`]+)['"`]/g;
// Wrapper helpers common in hand-rolled clients: requestJson('/posts'),
// apiJson('/login', { method: 'POST' }), fetchJson(...), httpGet(...).
const HTTP_WRAPPER_PATTERN = /\b(requestJson|apiJson|fetchJson|apiFetch|httpRequest|apiCall|request|api|client)\s*\(\s*['"`](\/[^'"`]*)['"`]/g;
const HTTP_VERB_WRAPPER_PATTERN = /\b(?:http|api|request)(Get|Post|Put|Patch|Delete)\s*\(\s*['"`]([^'"`]+)['"`]/g;
const FETCH_PATTERN = /\bfetch\s*\(\s*['"`]([^'"`]+)['"`]/g;

export interface VueBlock {
  content: string;
  startOffset: number; // character offset of content in the file
  attrs: string;
}

// Extract <script> / <script setup> blocks from a Vue SFC.
// Offsets keep line numbers true to the .vue file.
export function vueScriptBlocks(text: string): VueBlock[] {
  const blocks: VueBlock[] = [];
  const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    blocks.push({
      content: match[2],
      startOffset: match.index + match[0].indexOf(">") + 1,
      attrs: match[1],
    });
  }
  return blocks;
}

// Extract the <template> block, counting nested <template> tags so
// v-if/v-for wrapper templates do not end the block early.
export function vueTemplateBlock(text: string): VueBlock | undefined {
  const open = text.match(/<template\b([^>]*)>/);
  if (!open || open.index === undefined) return undefined;
  const contentStart = open.index + open[0].length;
  const tagPattern = /<\/?template\b[^>]*>/g;
  tagPattern.lastIndex = contentStart;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(text)) !== null) {
    if (match[0].startsWith("</")) {
      depth--;
      if (depth === 0) {
        return {
          content: text.slice(contentStart, match.index),
          startOffset: contentStart,
          attrs: open[1],
        };
      }
    } else if (!match[0].endsWith("/>")) {
      depth++;
    }
  }
  return { content: text.slice(contentStart), startOffset: contentStart, attrs: open[1] };
}

// Script text of a file with line numbers preserved: for .vue files
// only the script blocks, padded with blank lines to their real lines.
// Other files pass through unchanged. The probe loader uses this too.
// Strip a BOM and normalize CR-only / CRLF endings to \n, so line
// offsets and declaration patterns see the same shape everywhere.
// A BOM mid-file becomes a space (offsets stay true); the leading
// one goes entirely. Line counts never change.
export function normalizeSourceText(text: string): string {
  return text
    .replace(/^\uFEFF/, "")
    .replace(/\uFEFF/g, " ")
    .replace(/\r\n?/g, "\n");
}

export function scriptSourceOf(file: SourceFile): string {
  const text = normalizeSourceText(file.text);
  if (!file.path.endsWith(".vue")) return text;
  const lines = text.split("\n").map(() => "");
  for (const block of vueScriptBlocks(text)) {
    const startLine = text.slice(0, block.startOffset).split("\n").length - 1;
    block.content.split("\n").forEach((line, index) => {
      if (startLine + index < lines.length) lines[startLine + index] = line;
    });
  }
  return lines.join("\n");
}

// Component name from a .vue filename: ItemCard.vue -> ItemCard.
function componentNameOf(path: string): string {
  const base = path.split("/").pop() ?? path;
  return base.replace(/\.vue$/, "");
}

const NOT_CALLS = new Set([
  "if", "for", "while", "switch", "catch", "return", "typeof", "new",
  "function", "await", "yield", "delete", "void", "in", "of", "else",
  "do", "case", "throw", "instanceof", "class", "extends", "super",
  "import", "export", "const", "let", "var", "this",
]);

// Receivers whose methods are builtins, never project nodes:
// Object.entries, Array.from, JSON.parse, console.log, ...
const BUILTIN_RECEIVERS = new Set([
  "Object", "Array", "JSON", "Math", "Promise", "String", "Number",
  "Boolean", "Date", "Reflect", "Proxy", "Symbol", "BigInt", "RegExp",
  "Error", "Map", "Set", "WeakMap", "WeakSet", "console", "globalThis",
  "process", "Buffer", "window", "document", "localStorage",
  "sessionStorage", "navigator", "location", "history", "Intl",
  "Atomics", "WebAssembly", "performance", "crypto", "URL",
]);

// Method names so common that a unique match is still a guess we
// refuse to make: items.map, text.split, db.get, ...
const COMMON_METHODS = new Set([
  "get", "post", "put", "patch", "delete", "map", "filter", "forEach",
  "find", "findIndex", "some", "every", "reduce", "push", "pop", "shift",
  "unshift", "slice", "splice", "join", "split", "replace", "trim",
  "toString", "valueOf", "has", "add", "set", "clear", "then", "catch",
  "finally", "keys", "values", "entries", "includes", "indexOf",
  "startsWith", "endsWith", "toLowerCase", "toUpperCase", "concat",
  "flat", "flatMap", "sort", "reverse", "fill", "from", "of", "isArray",
  "parse", "stringify", "log", "warn", "error", "info", "debug",
  "query", "exec", "run", "all", "prepare", "where", "select", "insert",
  "update", "from", "limit", "offset", "orderBy", "groupBy", "values",
  "returning", "onConflictDoNothing", "onConflictDoUpdate", "emit",
  "on", "once", "off", "send", "json", "status", "listen", "use",
  "test", "match", "search", "charAt", "substring", "repeat", "padStart",
  "now", "random", "floor", "ceil", "round", "max", "min", "abs",
]);

const SIDE_EFFECT_HINTS: Array<[RegExp, string]> = [
  [/\b(fetch|axios|http\.request|https\.request)\s*\(/, "network"],
  [/\b(writeFile|readFile|createWriteStream|fs\.)/, "file"],
  [/\b(localStorage|sessionStorage)\b/, "storage"],
  [/\b(document\.|window\.)/, "dom"],
];

// Parse a parameter list into name and type text pairs.
// Splits respect brackets, so Record<string, number> stays one type.
// The TypeScript `this` parameter is not a real input.
export function parseInputs(paramText: string): BlockInput[] {
  if (!paramText.trim()) return [];
  return splitTopLevel(paramText, ",")
    .filter((part) => part.trim())
    .map((part) => {
      const colonParts = splitTopLevel(part, ":");
      const rawName = (colonParts[0] ?? "").trim()
        .replace(/^\.\.\./, "")
        .replace(/^(?:private|public|protected|readonly|override)\s+/, "");
      const optional = rawName.endsWith("?");
      const name = rawName.startsWith("{") || rawName.startsWith("[")
        ? "input"
        : rawName.split("=")[0].trim().replace(/\?$/, "");
      let typeText = colonParts.slice(1).join(":").trim();
      // Drop a default value: post: DbPost = fallback. A lone "=" at
      // depth zero, not the "=>" of a function type.
      let hasDefault = /=[^=>]/.test(rawName) || rawName.includes("=");
      let depth = 0;
      const maskedType = maskNonCode(typeText);
      for (let i = 0; i < maskedType.length; i++) {
        const ch = maskedType[i];
        if ("([{<".includes(ch)) depth++;
        else if (")]}>".includes(ch)) depth = Math.max(0, depth - 1);
        else if (ch === "=" && depth === 0 && maskedType[i + 1] !== ">") {
          typeText = typeText.slice(0, i).trim();
          hasDefault = true;
          break;
        }
      }
      return {
        name: name || "input",
        typeText: typeText || "unknown",
        optional: optional || undefined,
        hasDefault: hasDefault || undefined,
      };
    })
    .filter((input) => input.name.length > 0 && input.name !== "this");
}

// Names a parameter list binds, for shadow checks: plain names and
// destructured names, without their types or defaults.
function paramNamesOf(paramText: string): Set<string> {
  const names = new Set<string>();
  for (const part of splitTopLevel(paramText, ",")) {
    const head = splitTopLevel(part, ":")[0] ?? "";
    const binding = head.split("=")[0];
    for (const match of binding.matchAll(/[\p{L}_$][\p{L}\p{N}_$]*/gu)) {
      if (!["private", "public", "protected", "readonly", "override"]
        .includes(match[0])) {
        names.add(match[0]);
      }
    }
  }
  return names;
}

// Props of a Vue component from defineProps, typed or runtime form.
function vueProps(scriptText: string): BlockInput[] {
  const masked = maskNonCode(scriptText);
  const typed = masked.match(/defineProps\s*</);
  if (typed && typed.index !== undefined) {
    const open = scriptText.indexOf("<", typed.index);
    const close = matchingBracketMasked(masked, open);
    const inner = scriptText.slice(open + 1, close).trim();
    if (inner.startsWith("{")) {
      return splitTopLevel(inner.slice(1, -1), ";")
        .flatMap((part) => splitTopLevel(part, "\n"))
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const colon = part.indexOf(":");
          const name = (colon === -1 ? part : part.slice(0, colon))
            .trim().replace(/\?$/, "");
          const typeText = colon === -1 ? "unknown" : part.slice(colon + 1).trim();
          return { name, typeText: typeText || "unknown" };
        })
        .filter((input) => /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(input.name));
    }
    return [{ name: "props", typeText: inner }];
  }
  const runtime = masked.match(/defineProps\s*\(\s*\{/);
  if (runtime && runtime.index !== undefined) {
    const open = scriptText.indexOf("{", runtime.index);
    const close = matchingBracketMasked(masked, open);
    const inner = scriptText.slice(open + 1, close);
    return splitTopLevel(inner, ",")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const colon = part.indexOf(":");
        const name = (colon === -1 ? part : part.slice(0, colon)).trim();
        const rest = colon === -1 ? "" : part.slice(colon + 1);
        const ctor = rest.match(/\b(String|Number|Boolean|Array|Object|Date)\b/)?.[1];
        const typeText = ctor ? ctor.toLowerCase() : "unknown";
        return { name, typeText: typeText === "array" ? "unknown[]" : typeText };
      })
      .filter((input) => /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(input.name));
  }
  return [];
}

// Event names from defineEmits, typed or runtime form.
function vueEmits(scriptText: string): string[] {
  const masked = maskNonCode(scriptText);
  const typed = masked.match(/defineEmits\s*</);
  if (typed && typed.index !== undefined) {
    const open = scriptText.indexOf("<", typed.index);
    const close = matchingBracketMasked(masked, open);
    const inner = scriptText.slice(open + 1, close);
    const names = [...inner.matchAll(/['"]([\w:-]+)['"]/g)].map((m) => m[1]);
    return [...new Set(names)];
  }
  const runtime = scriptText.match(/defineEmits\s*\(\s*\[([^\]]*)\]/);
  if (runtime) {
    return [...runtime[1].matchAll(/['"]([\w:-]+)['"]/g)].map((m) => m[1]);
  }
  return [];
}

interface FoundBlock {
  node: GraphNode;
  bodyText: string; // masked body, for call scanning
  bodyOffset: number; // offset of bodyText in the file
  exported: boolean;
  paramNames: Set<string>;
  nameOffset: number;
}

interface FileContext {
  file: SourceFile;
  script: string;
  masked: string;
  spans: NonCodeSpan[];
  offsets: number[];
  blocks: FoundBlock[];
}

// End offset (exclusive) of an expression-bodied arrow function.
// Stops at a top-level ; or , an unmatched closer, or a newline
// that starts a new declaration (semicolon-free style), so the
// body never swallows the next function in the file.
function expressionEnd(masked: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < masked.length) {
    const ch = masked[i];
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) {
      if (depth === 0) return i;
      depth--;
    } else if (depth === 0 && (ch === ";" || ch === ",")) {
      return i;
    } else if (depth === 0 && ch === "\n") {
      const before = masked.slice(Math.max(start, i - 200), i).trimEnd();
      const after = masked.slice(i + 1, i + 501);
      const nextLine = after.match(/^[ \t]*(\S[^\n]*)/)?.[1] ?? "";
      // Continue when the expression clearly continues: trailing
      // operator, or the next line chains (.then, [index], ? :, ...).
      const continues = /[+\-*/%=<>!&|?:.,]$/.test(before)
        || before.endsWith("=>")
        || /^[.[\])?:+\-*/%<>=!&|]/.test(nextLine);
      const startsStatement = /^(export|const|let|var|function|class|import|return|if|for|while|switch|throw)\b/
        .test(nextLine)
        || /^[\p{L}_$][\p{L}\p{N}_$]*\s*=[^=>]/u.test(nextLine);
      if (!continues && startsStatement && before.length > 0) return i;
    }
    i++;
  }
  return i;
}

interface BodySpan {
  start: number; // first body offset (after {, or expression start)
  end: number; // offset just past the body
  textStart: number; // where masked body text begins
}

// Read a function body after its parameter list: optional return
// annotation, then a { block }, an => body, or a ; (overload or
// ambient signature, which is not a runnable node).
function readBody(
  masked: string, script: string, afterParams: number, arrowExpected: boolean,
): BodySpan | undefined {
  let at = skipSpace(masked, afterParams);
  if (masked[at] === ":") {
    // Consume the annotation on the original text so literal types
    // ('a' | 'b') read correctly; offsets are the same either way.
    at = skipSpace(masked, consumeType(script, at + 1));
  }
  if (masked.startsWith("=>", at)) {
    const exprAt = skipSpace(masked, at + 2);
    if (masked[exprAt] === "{") {
      const close = matchingBracketMasked(masked, exprAt);
      return { start: skipSpace(masked, exprAt + 1), end: close + 1, textStart: exprAt };
    }
    const end = expressionEnd(masked, exprAt);
    return { start: exprAt, end, textStart: exprAt };
  }
  if (arrowExpected) return undefined;
  if (masked[at] === "{") {
    const close = matchingBracketMasked(masked, at);
    return { start: skipSpace(masked, at + 1), end: close + 1, textStart: at };
  }
  return undefined; // ; overload, or something we do not model
}

// Find function, method, store, and component blocks in one file.
// script is the file text with Vue template/style blanked out.
function findBlocks(file: SourceFile, script: string, masked: string): FoundBlock[] {
  const offsets = lineOffsetsOf(script);
  const blocks: FoundBlock[] = [];
  const seenNameOffsets = new Set<number>();

  // Bracket stack top and enclosing { offset for every position,
  // computed once so candidate checks stay linear.
  const stackTopAt = new Array<string>(masked.length).fill("");
  const enclosingBraceAt = new Int32Array(masked.length).fill(-1);
  {
    const stack: Array<{ ch: string; at: number }> = [];
    const braceStack: number[] = [];
    for (let i = 0; i < masked.length; i++) {
      stackTopAt[i] = stack[stack.length - 1]?.ch ?? "";
      enclosingBraceAt[i] = braceStack[braceStack.length - 1] ?? -1;
      const ch = masked[i];
      if ("([{".includes(ch)) {
        stack.push({ ch, at: i });
        if (ch === "{") braceStack.push(i);
      } else if (")]}".includes(ch)) {
        const popped = stack.pop();
        if (popped?.ch === "{") braceStack.pop();
      }
    }
  }

  const addBlock = (options: {
    name: string;
    nameOffset: number;
    declOffset: number;
    kind: GraphNode["kind"];
    paramText: string;
    body: BodySpan;
    exported: boolean;
    defaultExport?: boolean;
    ownerName?: string;
  }) => {
    if (seenNameOffsets.has(options.nameOffset)) return;
    seenNameOffsets.add(options.nameOffset);
    const bodyText = masked.slice(options.body.textStart, options.body.end);
    const sideEffects = SIDE_EFFECT_HINTS
      .filter(([hint]) => hint.test(bodyText))
      .map(([, label]) => label);
    blocks.push({
      exported: options.exported,
      bodyText,
      bodyOffset: options.body.textStart,
      paramNames: paramNamesOf(options.paramText),
      nameOffset: options.nameOffset,
      node: {
        id: `${file.path}#${options.name}`,
        name: options.name,
        kind: options.kind,
        range: {
          file: file.path,
          startLine: lineAtOffset(offsets, options.declOffset),
          endLine: lineAtOffset(offsets, Math.max(options.declOffset, options.body.end - 1)),
          startColumn: columnAtOffset(offsets, options.nameOffset),
          bodyStartLine: lineAtOffset(offsets, options.body.start),
          bodyStartColumn: columnAtOffset(offsets, options.body.start),
        },
        entryPoint: false,
        inputs: parseInputs(options.paramText),
        sideEffects,
        confidence: "resolved",
        exported: options.exported || undefined,
        defaultExport: options.defaultExport || undefined,
        ownerName: options.ownerName,
      },
    });
  };

  // Parameter list at an opening paren: text and offset past ).
  const readParams = (openParen: number) => {
    const closeParen = matchingBracketMasked(masked, openParen);
    return {
      paramText: script.slice(openParen + 1, closeParen),
      after: closeParen + 1,
    };
  };

  // 1. Function declarations, including nested ones and generators.
  const functionPattern =
    /(?:^|\n|;|\})([ \t]*)(export\s+)?(default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([\p{L}_$][\p{L}\p{N}_$]*)/gu;
  let match: RegExpExecArray | null;
  while ((match = functionPattern.exec(masked)) !== null) {
    const name = match[4];
    const nameOffset = match.index + match[0].length - name.length;
    let at = skipSpace(masked, match.index + match[0].length);
    if (masked[at] === "<") at = skipSpace(masked, matchingBracketMasked(masked, at) + 1);
    if (masked[at] !== "(") continue;
    const { paramText, after } = readParams(at);
    const body = readBody(masked, script, after, false);
    if (!body) continue; // overload / ambient signature
    addBlock({
      name, nameOffset,
      declOffset: match.index + match[0].search(/\S/),
      kind: "function", paramText, body,
      exported: Boolean(match[2]),
      defaultExport: Boolean(match[3]),
    });
  }

  // 2. const/let/var bound to an arrow or function expression.
  // The => check is what keeps const x = (a + b) from indexing.
  const constPattern =
    /(?:^|\n|;|\})([ \t]*)(export\s+)?(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*)/gu;
  while ((match = constPattern.exec(masked)) !== null) {
    const name = match[3];
    const nameOffset = match.index + match[0].length - name.length;
    let at = skipSpace(masked, match.index + match[0].length);
    if (masked[at] === ":") {
      // Type annotation between the name and the =.
      at = skipSpace(masked, consumeType(masked, at + 1));
    }
    if (masked[at] !== "=" || masked[at + 1] === "=" || masked[at + 1] === ">") continue;
    at = skipSpace(masked, at + 1);
    const asyncMatch = masked.slice(at).match(/^async\b\s*/);
    if (asyncMatch && !masked.startsWith("async(", at)) {
      // async arrow / async function; a call to async() is not.
      const afterAsync = at + asyncMatch[0].length;
      if (/^function\b/.test(masked.slice(afterAsync))
        || masked[afterAsync] === "(" || masked[afterAsync] === "<"
        || /^[\p{L}_$]/u.test(masked[afterAsync] ?? "")) {
        at = afterAsync;
      }
    }
    if (/^function\b/.test(masked.slice(at))) {
      let fnAt = skipSpace(masked, at + "function".length);
      if (masked[fnAt] === "*") fnAt = skipSpace(masked, fnAt + 1);
      const innerName = masked.slice(fnAt).match(/^[\p{L}_$][\p{L}\p{N}_$]*/u);
      if (innerName) fnAt = skipSpace(masked, fnAt + innerName[0].length);
      if (masked[fnAt] !== "(") continue;
      const { paramText, after } = readParams(fnAt);
      const body = readBody(masked, script, after, false);
      if (!body) continue;
      addBlock({
        name, nameOffset,
        declOffset: match.index + match[0].search(/\S/),
        kind: "function", paramText, body,
        exported: Boolean(match[2]),
      });
      continue;
    }
    if (masked[at] === "<") {
      // Generic arrow: const f = <T,>(x: T) => x
      const genericClose = matchingBracketMasked(masked, at);
      const afterGeneric = skipSpace(masked, genericClose + 1);
      if (masked[afterGeneric] !== "(") continue;
      at = afterGeneric;
    }
    if (masked[at] === "(") {
      const { paramText, after } = readParams(at);
      const body = readBody(masked, script, after, true);
      if (!body) continue;
      addBlock({
        name, nameOffset,
        declOffset: match.index + match[0].search(/\S/),
        kind: "function", paramText, body,
        exported: Boolean(match[2]),
      });
      continue;
    }
    // Single-parameter arrow: const f = x => x * 2
    const single = masked.slice(at).match(/^([\p{L}_$][\p{L}\p{N}_$]*)\s*=>/u);
    if (single) {
      const body = readBody(masked, script, at + single[1].length, true);
      if (!body) continue;
      addBlock({
        name, nameOffset,
        declOffset: match.index + match[0].search(/\S/),
        kind: "function", paramText: single[1], body,
        exported: Boolean(match[2]),
      });
    }
  }

  // 3. Pinia stores: the node name is the useXStore binding.
  STORE_PATTERN.lastIndex = 0;
  while ((match = STORE_PATTERN.exec(masked)) !== null) {
    const openParen = match.index + match[0].length - 1;
    const closeParen = matchingBracketMasked(masked, openParen);
    addBlock({
      name: match[2],
      nameOffset: match.index + match[0].indexOf(match[2]),
      declOffset: match.index + match[0].search(/\S/),
      kind: "store", paramText: "",
      body: { start: openParen, end: closeParen + 1, textStart: openParen },
      exported: Boolean(match[1]),
    });
  }

  // Owner name for an object literal brace: const api = {, or a
  // property actions: { inside a store definition.
  const objectOwnerOf = (braceAt: number): string | undefined => {
    const before = masked.slice(Math.max(0, braceAt - 80), braceAt);
    const assigned = before.match(/([\p{L}_$][\p{L}\p{N}_$]*)\s*(?::[^=]*)?=\s*(?:async\s*)?$/u)
      ?? before.match(/([\p{L}_$][\p{L}\p{N}_$]*)\s*:\s*$/u);
    return assigned?.[1];
  };

  // 4. Class methods and arrow-function fields.
  const classPattern = /\bclass\s+([\p{L}_$][\p{L}\p{N}_$]*)?/gu;
  while ((match = classPattern.exec(masked)) !== null) {
    const className = match[1] ?? "anonymous";
    // Find the class body brace: the first { outside parentheses
    // (an extends expression may call a mixin with an object).
    let at = match.index + match[0].length;
    let parenDepth = 0;
    let bodyBrace = -1;
    while (at < masked.length) {
      const ch = masked[at];
      if (ch === "(" || ch === "[") parenDepth++;
      else if (ch === ")" || ch === "]") parenDepth--;
      else if (ch === "{" && parenDepth === 0) { bodyBrace = at; break; }
      else if (ch === ";" && parenDepth === 0) break;
      at++;
    }
    if (bodyBrace === -1) continue;
    const bodyClose = matchingBracketMasked(masked, bodyBrace);
    let i = bodyBrace + 1;
    while (i < bodyClose) {
      i = skipSpace(masked, i);
      if (masked[i] === ";") { i++; continue; }
      if (i >= bodyClose) break;
      const memberStart = i;
      let isAbstract = false;
      for (;;) {
        const modifier = masked.slice(i).match(
          /^(private|public|protected|readonly|abstract|override|static|accessor|async|declare|get|set)\s+/);
        if (!modifier) break;
        if (modifier[1] === "abstract" || modifier[1] === "declare") isAbstract = true;
        i += modifier[0].length;
      }
      if (masked[i] === "*") i = skipSpace(masked, i + 1);
      const nameMatch = masked.slice(i).match(/^(#[\p{L}_$][\p{L}\p{N}_$]*|[\p{L}_$][\p{L}\p{N}_$]*)/u);
      if (!nameMatch) { i++; continue; }
      const memberName = nameMatch[1];
      const nameOffset = i;
      i += memberName.length;
      let genericAt = skipSpace(masked, i);
      if (masked[genericAt] === "<") {
        const genericClose = matchingBracketMasked(masked, genericAt);
        if (masked[skipSpace(masked, genericClose + 1)] === "(") {
          i = genericClose + 1;
        }
      }
      i = skipSpace(masked, i);
      if (masked[i] === "?" || masked[i] === "!") i = skipSpace(masked, i + 1);
      if (masked[i] === "(" && !isAbstract) {
        const { paramText, after } = readParams(i);
        const body = readBody(masked, script, after, false);
        if (body) {
          addBlock({
            name: memberName.replace(/^#/, ""), nameOffset,
            declOffset: memberStart, kind: "method", paramText, body,
            exported: false, ownerName: className,
          });
          i = body.end;
          continue;
        }
      }
      // Arrow-function field: handler = async (event) => { ... }
      let fieldAt = i;
      if (masked[fieldAt] === ":") {
        fieldAt = skipSpace(masked, consumeType(masked, fieldAt + 1));
      }
      if (masked[fieldAt] === "=" && masked[fieldAt + 1] !== ">"
        && !isAbstract) {
        let valueAt = skipSpace(masked, fieldAt + 1);
        const asyncField = masked.slice(valueAt).match(/^async\s+/);
        if (asyncField) valueAt += asyncField[0].length;
        if (masked[valueAt] === "(") {
          const { paramText, after } = readParams(valueAt);
          const body = readBody(masked, script, after, true);
          if (body) {
            addBlock({
              name: memberName.replace(/^#/, ""), nameOffset,
              declOffset: memberStart, kind: "method", paramText, body,
              exported: false, ownerName: className,
            });
            i = body.end;
            continue;
          }
        }
      }
      // Skip the rest of this member.
      i = skipMember(masked, i, bodyClose);
      if (i <= memberStart) i = memberStart + 1;
    }
  }

  // 5. Object methods and property functions:
  // const api = { list() {}, get: async () => {}, fetch: function() {} }
  const memberPattern = /(?<![\p{L}\p{N}_$])([\p{L}_$][\p{L}\p{N}_$]*)(?=\s*(?:\(|<|:))/gu;
  while ((match = memberPattern.exec(masked)) !== null) {
    const name = match[1];
    const nameOffset = match.index;
    if (NOT_CALLS.has(name) || seenNameOffsets.has(nameOffset)) continue;
    if (stackTopAt[nameOffset] !== "{") continue;
    // Previous significant character must open a member position.
    let prev = nameOffset - 1;
    while (prev >= 0 && /\s/.test(masked[prev])) prev--;
    const prevChar = masked[prev] ?? "";
    if (!"{,;}".includes(prevChar)) {
      const prevWord = masked.slice(Math.max(0, prev - 12), prev + 1)
        .match(/(async|get|set|static|\*)$/)?.[1];
      if (!prevWord) continue;
    }
    const braceAt = enclosingBraceAt[nameOffset];
    const ownerName = () => braceAt >= 0 ? objectOwnerOf(braceAt) : undefined;
    let at = skipSpace(masked, nameOffset + name.length);
    if (masked[at] === "?") at = skipSpace(masked, at + 1);
    if (masked[at] === "<") {
      const genericClose = matchingBracketMasked(masked, at);
      if (masked[skipSpace(masked, genericClose + 1)] === "(") at = genericClose + 1;
      at = skipSpace(masked, at);
    }
    if (masked[at] === "(") {
      // Method shorthand. A body must follow; interface and type
      // literal signatures end with ; or } instead.
      const { paramText, after } = readParams(at);
      const body = readBody(masked, script, after, false);
      if (!body) continue;
      addBlock({
        name, nameOffset, declOffset: nameOffset, kind: "method",
        paramText, body, exported: false, ownerName: ownerName(),
      });
      continue;
    }
    if (masked[at] === ":") {
      let valueAt = skipSpace(masked, at + 1);
      const asyncValue = masked.slice(valueAt).match(/^async\s+/);
      if (asyncValue) valueAt += asyncValue[0].length;
      if (/^function\b/.test(masked.slice(valueAt))) {
        let fnAt = skipSpace(masked, valueAt + "function".length);
        if (masked[fnAt] === "*") fnAt = skipSpace(masked, fnAt + 1);
        const inner = masked.slice(fnAt).match(/^[\p{L}_$][\p{L}\p{N}_$]*/u);
        if (inner) fnAt = skipSpace(masked, fnAt + inner[0].length);
        if (masked[fnAt] !== "(") continue;
        const { paramText, after } = readParams(fnAt);
        const body = readBody(masked, script, after, false);
        if (!body) continue;
        addBlock({
          name, nameOffset, declOffset: nameOffset, kind: "method",
          paramText, body, exported: false, ownerName: ownerName(),
        });
        continue;
      }
      if (masked[valueAt] === "(") {
        const { paramText, after } = readParams(valueAt);
        const body = readBody(masked, script, after, true);
        if (!body) continue;
        // A function type in an interface reads the same way:
        // onClick: (event) => void; The body being a bare type
        // keyword gives it away.
        const bodyText = masked.slice(body.textStart, body.end).trim();
        if (/^(void|string|number|boolean|unknown|never|any|object|undefined|null)$/
          .test(bodyText)) {
          continue;
        }
        addBlock({
          name, nameOffset, declOffset: nameOffset, kind: "method",
          paramText, body, exported: false, ownerName: ownerName(),
        });
      }
    }
  }

  // 6. Vue component node: named from the filename, props as inputs.
  if (file.path.endsWith(".vue")) {
    const name = componentNameOf(file.path);
    const scriptBlock = vueScriptBlocks(file.text)[0];
    const isView = /(^|\/)views\//.test(file.path) || name === "App";
    const startOffset = scriptBlock?.startOffset ?? 0;
    blocks.push({
      exported: true,
      bodyText: masked,
      bodyOffset: 0,
      paramNames: new Set(),
      nameOffset: startOffset,
      node: {
        id: `${file.path}#${name}`,
        name,
        kind: "component",
        range: {
          file: file.path,
          startLine: lineAtOffset(offsets, startOffset),
          endLine: offsets.length,
        },
        entryPoint: isView,
        inputs: vueProps(script),
        sideEffects: [],
        emits: vueEmits(script),
        confidence: "resolved",
        exported: true,
      },
    });
  }
  return blocks;
}

// Skip one class member from just after its name: past its ; or body.
function skipMember(masked: string, i: number, limit: number): number {
  let depth = 0;
  while (i < limit) {
    const ch = masked[i];
    if ("([{".includes(ch)) {
      if (ch === "{" && depth === 0) {
        const close = matchingBracketMasked(masked, i);
        const after = skipSpace(masked, close + 1);
        if (masked[after] === ";") return after + 1;
        if (masked[after] === "." || masked[after] === "("
          || masked[after] === "[") {
          i = close + 1;
          continue;
        }
        return close + 1;
      }
      depth++;
    } else if (")]}".includes(ch)) {
      if (depth === 0) return i;
      depth--;
    } else if (ch === ";" && depth === 0) {
      return i + 1;
    }
    i++;
  }
  return i;
}

interface ImportInfo {
  file: string;
  original: string; // exported name, "default", or "*" for namespace
}

// Resolve a relative or @/ import source to a known file path.
function resolveImportSource(
  source: string, fromPath: string, knownPaths: Set<string>,
): string | undefined {
  if (source.startsWith("@/")) {
    const rest = source.slice(2);
    return [...knownPaths].find((candidate) =>
      [rest, `${rest}.ts`, `${rest}.tsx`, `${rest}.js`, `${rest}.jsx`,
        `${rest}.vue`, `${rest}/index.ts`, `${rest}/index.vue`]
        .some((suffix) => candidate === suffix || candidate.endsWith(`/${suffix}`)));
  }
  if (!source.startsWith(".")) return undefined;
  const dir = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/")) : "";
  const base = normalizePath(`${dir}/${source}`);
  return [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.jsx`,
    `${base}.mjs`, `${base}.vue`, base.replace(/\.js$/, ".ts"),
    base.replace(/\.js$/, ".tsx"), `${base}/index.ts`,
    `${base}/index.tsx`, `${base}/index.js`, `${base}/index.vue`]
    .find((candidate) => knownPaths.has(candidate));
}

// Map imported local names to their file and original exported name,
// so aliased imports (helper as assist) and namespace imports
// (ns.helper()) resolve to the real node.
function importMap(
  context: FileContext, knownPaths: Set<string>,
): Map<string, ImportInfo> {
  const map = new Map<string, ImportInfo>();
  const { script, spans } = context;
  IMPORT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = IMPORT_PATTERN.exec(script)) !== null) {
    if (insideSpans(spans, match.index)) continue;
    const target = resolveImportSource(match[6], context.file.path, knownPaths);
    if (!target) continue;
    const namedList = match[1] ?? match[4];
    if (namedList) {
      for (const part of namedList.split(",")) {
        const binding = part.trim().replace(/^type\s+/, "")
          .match(/^([\p{L}_$][\p{L}\p{N}_$]*)(?:\s+as\s+([\p{L}_$][\p{L}\p{N}_$]*))?$/u);
        if (binding) {
          map.set(binding[2] ?? binding[1],
            { file: target, original: binding[1] });
        }
      }
    }
    const namespace = match[2] ?? match[5];
    if (namespace) map.set(namespace, { file: target, original: "*" });
    if (match[3]) map.set(match[3], { file: target, original: "default" });
  }
  // CommonJS: const api = require('./api'), const { list } = require(...)
  REQUIRE_PATTERN.lastIndex = 0;
  while ((match = REQUIRE_PATTERN.exec(script)) !== null) {
    if (insideSpans(spans, match.index)) continue;
    const target = resolveImportSource(match[2], context.file.path, knownPaths);
    if (!target) continue;
    if (match[1].startsWith("{")) {
      for (const part of match[1].slice(1, -1).split(",")) {
        const binding = part.trim()
          .match(/^([\p{L}_$][\p{L}\p{N}_$]*)(?:\s*:\s*([\p{L}_$][\p{L}\p{N}_$]*))?$/u);
        if (binding) {
          map.set(binding[2] ?? binding[1],
            { file: target, original: binding[1] });
        }
      }
    } else {
      map.set(match[1], { file: target, original: "*" });
    }
  }
  return map;
}

// Re-exports: export { helper as assist } from './helper'.
// Maps the exported name to where the real definition lives.
function reexportMap(
  context: FileContext, knownPaths: Set<string>,
): Map<string, ImportInfo> {
  const map = new Map<string, ImportInfo>();
  REEXPORT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = REEXPORT_PATTERN.exec(context.script)) !== null) {
    if (insideSpans(context.spans, match.index)) continue;
    const target = resolveImportSource(match[2], context.file.path, knownPaths);
    if (!target) continue;
    for (const part of match[1].split(",")) {
      const binding = part.trim().replace(/^type\s+/, "")
        .match(/^([\p{L}_$][\p{L}\p{N}_$]*)(?:\s+as\s+([\p{L}_$][\p{L}\p{N}_$]*))?$/u);
      if (binding) {
        map.set(binding[2] ?? binding[1],
          { file: target, original: binding[1] });
      }
    }
  }
  return map;
}

// Resolve "." and ".." segments in a relative path.
function normalizePath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "." || part === "") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

// Normalize a client or route path for matching: strip origin and
// query, turn ${...} segments into :id, ensure a leading slash.
export function normalizeRoutePath(raw: string): string {
  let path = raw.trim();
  path = path.replace(/^https?:\/\/[^/]+/i, "");
  path = path.split(/[?#]/)[0];
  path = path.replace(/\$\{[^}]+\}/g, ":id");
  path = path.replace(/\[([^\]]+)\]/g, ":$1");
  if (!path.startsWith("/")) path = `/${path}`;
  if (path.length > 1) path = path.replace(/\/+$/, "");
  return path;
}

// Middleware and handler names in one route registration, in
// order. callOpen is the offset of the registration's "(" in the
// masked script; the first argument is the path and is skipped.
// Named handlers keep their name, factory calls keep "name()",
// inline arrows/functions read "handler (inline)".
export function parseRouteHandlerChain(
  masked: string, callOpen: number,
): string[] {
  if (masked[callOpen] !== "(") return [];
  const close = matchingBracketMasked(masked, callOpen);
  const args = splitTopLevel(masked.slice(callOpen + 1, close), ",");
  const chain: string[] = [];
  const describe = (raw: string): void => {
    const arg = raw.trim();
    if (!arg) return;
    if (arg.startsWith("[") && arg.endsWith("]")) {
      for (const inner of splitTopLevel(arg.slice(1, -1), ",")) {
        describe(inner);
      }
      return;
    }
    const named = arg.match(
      /^(?:async\s+)?([\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)*)$/u);
    if (named) {
      chain.push(named[1]);
      return;
    }
    const factory = arg.match(
      /^([\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)*)\s*\(/u);
    if (factory && !/^(?:async|function)\b/.test(arg)) {
      chain.push(`${factory[1]}()`);
      return;
    }
    if (/=>/.test(arg) || /^(?:async\s+)?function\b/.test(arg)) {
      chain.push("handler (inline)");
      return;
    }
    chain.push("handler (expression)");
  };
  for (const arg of args.slice(1)) describe(arg);
  return chain.slice(0, 12);
}

// Path with parameter names erased: /users/:id and /users/:userId
// share a key, so they match as a guess rather than not at all.
function routeKey(path: string): string {
  return path.split("/").map((segment) =>
    segment.startsWith(":") || segment === "*" ? ":param" : segment).join("/");
}

const TEMPLATE_BUILTINS = new Set([
  "component", "slot", "transition", "transition-group", "keep-alive",
  "teleport", "suspense", "router-view", "router-link",
]);

// kebab-case template tag to PascalCase component name.
function pascalCase(tag: string): string {
  return tag.split("-").map((part) =>
    part ? part[0].toUpperCase() + part.slice(1) : part).join("");
}

// Build the graph index for a set of source files.
export function indexFiles(allFiles: SourceFile[]): GraphIndex {
  const started = Date.now();
  const notes: string[] = [];
  let skippedFiles = 0;
  // Duplicate paths (same file listed twice) index once, first
  // copy wins, so node ids stay unique and counts stay honest.
  const seenPaths = new Set<string>();
  const deduped = allFiles.filter((file) => {
    if (seenPaths.has(file.path)) return false;
    seenPaths.add(file.path);
    return true;
  }).map((file) => ({ path: file.path, text: normalizeSourceText(file.text) }));
  const files = deduped.filter((file) => {
    const segments = file.path.split("/");
    if (segments.some((segment) => CONFIG.skippedSegments.has(segment))) {
      skippedFiles++;
      return false;
    }
    if (file.text.length > CONFIG.maxFileChars) {
      skippedFiles++;
      notes.push(
        `Skipped ${file.path}: over ${CONFIG.maxFileChars / 1_000_000} MB, ` +
        "likely generated or bundled code.");
      return false;
    }
    return true;
  });
  if (skippedFiles > 0 && notes.length === 0) {
    notes.push(`Skipped ${skippedFiles} file(s) in generated folders.`);
  }
  const knownPaths = new Set(files.map((file) => file.path));
  const contexts = new Map<string, FileContext>();
  const nodes: GraphNode[] = [];
  const wires: GraphWire[] = [];
  const wireKeys = new Set<string>();
  const addWire = (fromId: string, toId: string, confidence: GraphWire["confidence"]) => {
    const key = `${fromId}\u0000${toId}`;
    if (fromId === toId || wireKeys.has(key)) return;
    wireKeys.add(key);
    wires.push({ fromId, toId, confidence });
  };

  for (const file of files) {
    const script = scriptSourceOf(file);
    const { masked, spans } = maskAndSpans(script);
    primeMaskCache(script, masked);
    const context: FileContext = {
      file, script, masked, spans,
      offsets: lineOffsetsOf(script),
      blocks: findBlocks(file, script, masked),
    };
    contexts.set(file.path, context);
    nodes.push(...context.blocks.map((block) => block.node));
  }

  // Routes first, so client HTTP calls can wire to them.
  interface RouteNode {
    node: GraphNode; method: string; path: string; order: number;
  }
  const routes: RouteNode[] = [];
  const routeIds = new Set<string>();
  const addRoute = (
    context: FileContext, method: string, rawPath: string, at: number,
    callOpen: number,
  ) => {
    const path = normalizeRoutePath(rawPath);
    const name = `${method} ${path}`;
    const line = lineAtOffset(context.offsets, at);
    const handlerChain = parseRouteHandlerChain(context.masked, callOpen);
    const node: GraphNode = {
      id: `${context.file.path}#route:${name}`, name, kind: "route",
      range: { file: context.file.path, startLine: line, endLine: line },
      entryPoint: true, inputs: [], sideEffects: ["network"],
      confidence: "resolved",
      handlerChain: handlerChain.length ? handlerChain : undefined,
    };
    if (routeIds.has(node.id)) return;
    routeIds.add(node.id);
    nodes.push(node);
    routes.push({ node, method, path, order: routes.length });
  };
  for (const context of contexts.values()) {
    let routeMatch: RegExpExecArray | null;
    ROUTE_PATTERN.lastIndex = 0;
    while ((routeMatch = ROUTE_PATTERN.exec(context.script)) !== null) {
      if (insideSpans(context.spans, routeMatch.index)) continue;
      addRoute(context, routeMatch[1].toUpperCase(), routeMatch[2],
        routeMatch.index,
        context.masked.indexOf("(", routeMatch.index));
    }
    ROUTE_CHAIN_PATTERN.lastIndex = 0;
    while ((routeMatch = ROUTE_CHAIN_PATTERN.exec(context.script)) !== null) {
      if (insideSpans(context.spans, routeMatch.index)) continue;
      addRoute(context, routeMatch[2].toUpperCase(), routeMatch[1],
        routeMatch.index,
        routeMatch.index + routeMatch[0].length - 1);
    }
  }

  // Duplicate ids (same file and name, e.g. two methods or a
  // redeclared function) get a line suffix; unique ids stay stable
  // so saved layouts and budgets keep matching.
  {
    const byId = new Map<string, GraphNode[]>();
    for (const node of nodes) {
      const list = byId.get(node.id) ?? [];
      list.push(node);
      byId.set(node.id, list);
    }
    for (const [id, list] of byId) {
      if (list.length < 2) continue;
      for (const node of list) {
        node.id = `${id}@${node.range.startLine}`;
      }
      const stillDup = new Map<string, GraphNode[]>();
      for (const node of list) {
        const group = stillDup.get(node.id) ?? [];
        group.push(node);
        stillDup.set(node.id, group);
      }
      for (const group of stillDup.values()) {
        if (group.length < 2) continue;
        group.forEach((node, index) => {
          node.id = `${node.id}:${node.range.startColumn ?? index}`;
        });
      }
    }
  }

  // Resolution maps, built after id disambiguation.
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const nodesByFileAndName = new Map<string, GraphNode[]>();
  const methodsByName = new Map<string, GraphNode[]>();
  for (const node of nodes) {
    const key = `${node.range.file}\u0000${node.name}`;
    const list = nodesByFileAndName.get(key) ?? [];
    list.push(node);
    nodesByFileAndName.set(key, list);
    if (node.kind === "method") {
      const methods = methodsByName.get(node.name) ?? [];
      methods.push(node);
      methodsByName.set(node.name, methods);
    }
  }
  const nodesByFile = new Map<string, GraphNode[]>();
  const componentByName = new Map<string, GraphNode>();
  for (const node of nodes) {
    const list = nodesByFile.get(node.range.file) ?? [];
    list.push(node);
    nodesByFile.set(node.range.file, list);
    if (node.kind === "component" && !componentByName.has(node.name)) {
      componentByName.set(node.name, node);
    }
  }
  // Route handler lookup by file + "METHOD /path", first wins.
  const routeNodeByFileAndName = new Map<string, GraphNode>();
  for (const route of routes) {
    const key = `${route.node.range.file}\u0000${route.node.name}`;
    if (!routeNodeByFileAndName.has(key)) {
      routeNodeByFileAndName.set(key, route.node);
    }
  }
  // HTTP route matching maps: first route per (key, method), plus
  // first overall and first ALL, so a client call never scans the
  // whole route list. Suffix maps cover baseURL splits both ways.
  type RoutePick = Map<string, RouteNode>;
  const routePick = (map: RoutePick, key: string, route: RouteNode) => {
    for (const suffix of [route.method, "*"]) {
      const full = `${key}\u0000${suffix}`;
      if (!map.has(full)) map.set(full, route);
    }
  };
  const routesByPath: RoutePick = new Map();
  const routesByKey: RoutePick = new Map();
  const routesByPathSuffix: RoutePick = new Map();
  const routesByKeySuffix: RoutePick = new Map();
  const suffixesOf = (path: string): string[] => {
    const out: string[] = [];
    for (let i = 1; i < path.length; i++) {
      if (path[i] === "/") out.push(path.slice(i));
    }
    return out;
  };
  for (const route of routes) {
    routePick(routesByPath, route.path, route);
    routePick(routesByKey, routeKey(route.path), route);
    for (const suffix of suffixesOf(route.path)) {
      routePick(routesByPathSuffix, suffix, route);
    }
    for (const suffix of suffixesOf(routeKey(route.path))) {
      routePick(routesByKeySuffix, suffix, route);
    }
  }
  const pickRoute = (
    map: RoutePick, key: string, method: string | undefined,
  ): RouteNode | undefined => {
    if (!method) return map.get(`${key}\u0000*`);
    const exact = map.get(`${key}\u0000${method}`);
    const all = map.get(`${key}\u0000ALL`);
    if (!exact) return all;
    if (!all) return exact;
    return exact.order <= all.order ? exact : all;
  };
  const importsByFile = new Map<string, Map<string, ImportInfo>>();
  const reexportsByFile = new Map<string, Map<string, ImportInfo>>();
  for (const context of contexts.values()) {
    importsByFile.set(context.file.path, importMap(context, knownPaths));
    reexportsByFile.set(context.file.path, reexportMap(context, knownPaths));
  }

  // Pick among same-name candidates: exported first, then the last
  // definition at or before the call line, then the first.
  const pickCandidate = (
    candidates: GraphNode[] | undefined, callLine?: number,
  ): GraphNode | undefined => {
    if (!candidates || candidates.length === 0) return undefined;
    if (candidates.length === 1) return candidates[0];
    const exported = candidates.filter((node) => node.exported);
    const pool = exported.length > 0 ? exported : candidates;
    if (callLine !== undefined) {
      const before = pool.filter((node) => node.range.startLine <= callLine);
      if (before.length > 0) return before[before.length - 1];
    }
    return pool[0];
  };

  // Node for an exported name in a file, following re-export chains.
  const resolveExported = (
    file: string, original: string, callLine?: number, depth = 0,
  ): GraphNode | undefined => {
    if (depth > 5) return undefined;
    if (original === "default") {
      const inFile = nodesByFile.get(file) ?? [];
      return inFile.find((node) => node.defaultExport)
        ?? inFile.find((node) => node.kind === "component")
        ?? pickCandidate(
          inFile.filter((node) => node.exported && node.kind === "function"),
          callLine);
    }
    const direct = pickCandidate(
      nodesByFileAndName.get(`${file}\u0000${original}`), callLine);
    if (direct) return direct;
    const reexport = reexportsByFile.get(file)?.get(original);
    if (reexport) {
      return resolveExported(reexport.file, reexport.original, callLine, depth + 1);
    }
    return undefined;
  };

  // Structured probe mocks for each input's named type.
  const maskedByPath = new Map(
    [...contexts.values()].map((context) => [context.file.path, context.masked]));
  const declarations = collectTypeDeclarations(files, maskedByPath);
  const tables = collectDrizzleTables(files, maskedByPath);
  for (const context of contexts.values()) {
    const imports = importsByFile.get(context.file.path) ?? new Map();
    for (const block of context.blocks) {
      for (const input of block.node.inputs) {
        const bareName = input.typeText.trim().match(/^([\p{L}_$][\p{L}\p{N}_$]*)/u)?.[1];
        const preferred = [context.file.path];
        if (bareName && imports.has(bareName)) {
          preferred.push(imports.get(bareName)?.file as string);
        }
        const { template, note } = mockTemplateForType(
          input.typeText, declarations, preferred, tables);
        if (template !== undefined) input.mockTemplate = template;
        if (note !== undefined) input.mockNote = note;
      }
    }
  }

  const calledIds = new Set<string>();
  const externalTargetIds = new Set<string>();

  // Smallest block in a file whose range contains a line. Built
  // once per file as a line -> block map (smallest ranges claim
  // their lines first, union-find skips claimed lines), so 5k HTTP
  // calls in one file do not each rescan 10k blocks.
  const enclosingCache = new Map<FileContext, Array<FoundBlock | undefined>>();
  const enclosingBlock = (context: FileContext, line: number): FoundBlock | undefined => {
    let byLine = enclosingCache.get(context);
    if (!byLine) {
      const maxLine = context.offsets.length;
      byLine = new Array<FoundBlock | undefined>(maxLine + 2);
      const parent = Array.from({ length: maxLine + 3 }, (_unused, i) => i);
      const find = (x: number): number => {
        let root = x;
        while (parent[root] !== root) root = parent[root];
        while (parent[x] !== root) { const next = parent[x]; parent[x] = root; x = next; }
        return root;
      };
      const sorted = context.blocks
        .filter((block) => block.node.kind !== "component")
        .sort((a, b) =>
          (a.node.range.endLine - a.node.range.startLine)
          - (b.node.range.endLine - b.node.range.startLine));
      for (const block of sorted) {
        const end = Math.min(block.node.range.endLine, maxLine);
        let at = find(Math.max(1, block.node.range.startLine));
        while (at <= end) {
          byLine[at] = block;
          parent[at] = at + 1; // claimed; skip next time
          at = find(at);
        }
      }
      enclosingCache.set(context, byLine);
    }
    return byLine[line]
      ?? context.blocks.find((block) => block.node.kind === "component");
  };

  const externalNode = (context: FileContext, line: number): GraphNode => {
    const externalId = `${context.file.path}#external:${line}`;
    let external = nodeById.get(externalId);
    if (!external) {
      external = {
        id: externalId, name: "User action", kind: "external",
        range: { file: context.file.path, startLine: line, endLine: line },
        entryPoint: true, inputs: [], sideEffects: [], confidence: "guessed",
      };
      nodes.push(external);
      nodeById.set(externalId, external);
    }
    return external;
  };

  for (const context of contexts.values()) {
    const { file, script, masked, spans, offsets } = context;
    const imports = importsByFile.get(file.path) ?? new Map<string, ImportInfo>();

    // Resolve a plain name called in this file.
    const resolveName = (name: string, callLine?: number): GraphNode | undefined => {
      const local = pickCandidate(
        nodesByFileAndName.get(`${file.path}\u0000${name}`), callLine);
      if (local) return local;
      const imported = imports.get(name);
      if (imported && imported.original !== "*") {
        return resolveExported(imported.file, imported.original, callLine);
      }
      return undefined;
    };

    // Variables bound to a Pinia store or a class instance, so
    // session.logout() and repo.get() resolve to real nodes.
    const storeVars = new Map<string, string>(); // var -> store file
    for (const assignment of masked.matchAll(
      /(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*=\s*(use[A-Z][\w$]*Store)\s*\(/gu)) {
      const storeImport = imports.get(assignment[2]);
      if (storeImport) storeVars.set(assignment[1], storeImport.file);
      else if (nodesByFileAndName.has(`${file.path}\u0000${assignment[2]}`)) {
        storeVars.set(assignment[1], file.path);
      }
    }
    const classVars = new Map<string, { className: string; file: string }>();
    for (const assignment of masked.matchAll(
      /(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*(?::[^=]+)?=\s*new\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*\(/gu)) {
      const classImport = imports.get(assignment[2]);
      classVars.set(assignment[1], {
        className: assignment[2],
        file: classImport?.file ?? file.path,
      });
    }

    // Resolve a member call receiver.method() to a node, honestly:
    // namespace/store/class/imported-object receivers resolve; a
    // uniquely named method guesses; builtins and common names
    // never wire.
    const resolveMember = (
      root: string, receiver: string, method: string,
      block: FoundBlock, callLine: number,
    ): { node: GraphNode; confidence: GraphWire["confidence"] } | undefined => {
      if (BUILTIN_RECEIVERS.has(root) || BUILTIN_RECEIVERS.has(receiver)) {
        return undefined;
      }
      const inFile = (targetFile: string) =>
        pickCandidate(nodesByFileAndName.get(`${targetFile}\u0000${method}`), callLine);
      if (root === "this") {
        const owner = block.node.ownerName;
        const candidates = (nodesByFileAndName.get(`${file.path}\u0000${method}`) ?? [])
          .filter((node) => !owner || node.ownerName === owner);
        const node = pickCandidate(candidates, callLine);
        return node ? { node, confidence: "resolved" } : undefined;
      }
      const rootImport = imports.get(root);
      if (rootImport?.original === "*" && receiver === root) {
        const node = resolveExported(rootImport.file, method, callLine);
        return node ? { node, confidence: "resolved" } : undefined;
      }
      if (storeVars.has(receiver)) {
        const node = inFile(storeVars.get(receiver) as string);
        return node ? { node, confidence: "resolved" } : undefined;
      }
      if (classVars.has(receiver)) {
        const { className, file: classFile } = classVars.get(receiver) as
          { className: string; file: string };
        const candidates = (nodesByFileAndName.get(`${classFile}\u0000${method}`) ?? [])
          .filter((node) => node.ownerName === className
            || node.ownerName === imports.get(className)?.original);
        const node = pickCandidate(candidates, callLine);
        return node ? { node, confidence: "resolved" } : undefined;
      }
      if (rootImport && receiver === root) {
        // Imported object: import api from './api'; api.list()
        const node = inFile(rootImport.file);
        if (node && (node.kind === "method" || node.kind === "function")) {
          return { node, confidence: "resolved" };
        }
        return undefined;
      }
      // Local object literal: const api = { list() {} }; api.list()
      const localObject = (nodesByFileAndName.get(`${file.path}\u0000${method}`) ?? [])
        .filter((node) => node.ownerName === receiver);
      if (localObject.length > 0) {
        const node = pickCandidate(localObject, callLine);
        return node ? { node, confidence: "resolved" } : undefined;
      }
      if (COMMON_METHODS.has(method)) return undefined;
      const unique = methodsByName.get(method) ?? [];
      if (unique.length === 1) {
        return { node: unique[0], confidence: "guessed" };
      }
      return undefined;
    };

    // Calls inside each block body, scanned on masked text.
    for (const block of context.blocks) {
      if (block.node.kind === "component") continue;
      const body = block.bodyText;
      const lineOf = (at: number) => lineAtOffset(offsets, block.bodyOffset + at);
      // Names declared as plain variables in the body shadow imports.
      const localVars = new Set<string>();
      for (const decl of body.matchAll(/\b(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*)/gu)) {
        localVars.add(decl[1]);
      }

      // Member calls first: a.b.c(), ns.helper(), this.save()
      const memberPattern =
        /(?<![\p{L}\p{N}_$])(?<!(?<!\.\.)\.)([\p{L}_$][\p{L}\p{N}_$]*|this)((?:\s*(?:\?\.)?\.\s*[\p{L}_$][\p{L}\p{N}_$]*)+)/gu;
      let memberMatch: RegExpExecArray | null;
      while ((memberMatch = memberPattern.exec(body)) !== null) {
        const parts = [memberMatch[1],
          ...memberMatch[2].split(".").map((part) => part.trim().replace(/^\?/, ""))
            .filter(Boolean)];
        const method = parts[parts.length - 1];
        const receiver = parts[parts.length - 2];
        const after = skipSpace(body, memberMatch.index + memberMatch[0].length);
        if (!isCallAt(body, after)) continue;
        if (NOT_CALLS.has(method)) continue;
        const resolved = resolveMember(
          parts[0], receiver, method, block, lineOf(memberMatch.index));
        if (resolved && resolved.node.id !== block.node.id) {
          calledIds.add(resolved.node.id);
          addWire(block.node.id, resolved.node.id, resolved.confidence);
        }
      }

      // Plain calls: helper(), helper<T>(), await helper()
      const callPattern = /(?<![\p{L}\p{N}_$])([\p{L}_$][\p{L}\p{N}_$]*)(?=\s*(?:\(|<))/gu;
      let callMatch: RegExpExecArray | null;
      while ((callMatch = callPattern.exec(body)) !== null) {
        const calleeName = callMatch[1];
        if (NOT_CALLS.has(calleeName)) continue;
        // Member names are handled above; declarations are not calls.
        let prev = callMatch.index - 1;
        while (prev >= 0 && /\s/.test(body[prev])) prev--;
        if (body[prev] === ".") continue;
        const prevWord = body.slice(Math.max(0, prev - 10), prev + 1)
          .match(/(function|class|new)$/)?.[1];
        if (prevWord === "function" || prevWord === "class") continue;
        const after = skipSpace(body, callMatch.index + calleeName.length);
        if (!isCallAt(body, after)) continue;
        // A method definition inside an object in the body:
        // { save() { ... } } is a declaration, not a call.
        if ("{,;".includes(body[prev] ?? "")) {
          const openParen = body.indexOf("(", after);
          if (openParen !== -1) {
            const closeParen = matchingBracketMasked(body, openParen);
            const afterParams = skipSpace(body, closeParen + 1);
            if (body[afterParams] === "{"
              || (body[afterParams] === ":"
                && body[skipSpace(body, consumeType(body, afterParams + 1))] === "{")) {
              continue;
            }
          }
        }
        if (block.paramNames.has(calleeName)) continue; // shadowed
        const callLine = lineOf(callMatch.index);
        const target = resolveName(calleeName, callLine);
        if (target) {
          if (target.id === block.node.id) continue;
          // A local variable with this name and no local node at
          // the call site means the import is shadowed.
          if (localVars.has(calleeName)
            && target.range.file !== file.path) continue;
          calledIds.add(target.id);
          addWire(block.node.id, target.id, "resolved");
        } else if (imports.has(calleeName)
          && imports.get(calleeName)?.original !== "*") {
          const guessId = `unresolved#${calleeName}`;
          if (!nodeById.has(guessId)) {
            const guess: GraphNode = {
              id: guessId, name: calleeName, kind: "external",
              range: {
                file: file.path,
                startLine: block.node.range.startLine,
                endLine: block.node.range.startLine,
              },
              entryPoint: false, inputs: [], sideEffects: [],
              confidence: "unresolved",
            };
            nodes.push(guess);
            nodeById.set(guessId, guess);
          }
          addWire(block.node.id, guessId, "unresolved");
        }
      }

      // Callback references: items.map(helper), setInterval(tick, 50)
      const callbackPattern =
        /(?:\.(?:map|filter|forEach|find|findIndex|some|every|reduce|sort|then|catch)|\b(?:setTimeout|setInterval|requestAnimationFrame|queueMicrotask|addEventListener))\s*\(\s*(?:'[^']*'|"[^"]*"\s*,\s*)?([\p{L}_$][\p{L}\p{N}_$]*)\s*[,)]/gu;
      let callbackMatch: RegExpExecArray | null;
      const maskedBody = body;
      while ((callbackMatch = callbackPattern.exec(maskedBody)) !== null) {
        const name = callbackMatch[1];
        if (NOT_CALLS.has(name) || block.paramNames.has(name)) continue;
        const target = resolveName(name, lineOf(callbackMatch.index));
        if (target && target.id !== block.node.id) {
          calledIds.add(target.id);
          addWire(block.node.id, target.id, "resolved");
        }
      }

      // JSX component usage: <ItemCard post={post} />
      const jsxPattern = /<([A-Z][A-Za-z0-9_$]*)(?:\.([A-Z][A-Za-z0-9_$]*))?[\s/>]/g;
      let jsxMatch: RegExpExecArray | null;
      while ((jsxMatch = jsxPattern.exec(body)) !== null) {
        let prev = jsxMatch.index - 1;
        while (prev >= 0 && /\s/.test(body[prev])) prev--;
        // A tag follows (, =, return, ?, :, &&, [, {, ,, ;, >, or
        // starts a line. a < B > c comparisons do not.
        const prevChar = body[prev] ?? "";
        if (prevChar && !"([=?:&|{,;>".includes(prevChar)
          && !/\breturn$/.test(body.slice(Math.max(0, prev - 6), prev + 1))) {
          continue;
        }
        const componentName = jsxMatch[2] ?? jsxMatch[1];
        let target: GraphNode | undefined;
        if (jsxMatch[2]) {
          const rootImport = imports.get(jsxMatch[1]);
          if (rootImport?.original === "*") {
            target = resolveExported(rootImport.file, componentName);
          }
        } else {
          target = resolveName(componentName, lineOf(jsxMatch.index))
            ?? componentByName.get(componentName);
        }
        if (target && target.id !== block.node.id
          && (target.kind === "component" || target.kind === "function")) {
          calledIds.add(target.id);
          addWire(block.node.id, target.id,
            target.kind === "component" ? "resolved" : "guessed");
        }
      }
    }

    // Route -> every named middleware/handler in the registration.
    for (const pattern of [ROUTE_PATTERN, ROUTE_CHAIN_PATTERN]) {
      let routeMatch: RegExpExecArray | null;
      pattern.lastIndex = 0;
      while ((routeMatch = pattern.exec(script)) !== null) {
        if (insideSpans(spans, routeMatch.index)) continue;
        const chained = pattern === ROUTE_CHAIN_PATTERN;
        const method = (chained ? routeMatch[2] : routeMatch[1]).toUpperCase();
        const rawPath = chained ? routeMatch[1] : routeMatch[2];
        const name = `${method} ${normalizeRoutePath(rawPath)}`;
        const routeNode = routeNodeByFileAndName.get(`${file.path}\u0000${name}`);
        if (!routeNode) continue;
        for (const entry of routeNode.handlerChain ?? []) {
          const handlerName = entry.replace(/\(\)$/, "");
          if (handlerName.startsWith("handler (")
            || ["req", "res", "next"].includes(handlerName)) continue;
          let handler: GraphNode | undefined;
          if (handlerName.includes(".")) {
            const [root, member] = handlerName.split(".");
            const rootImport = imports.get(root);
            if (rootImport) {
              handler = pickCandidate(
                nodesByFileAndName.get(`${rootImport.file}\u0000${member}`));
            }
          } else {
            handler = resolveName(
              handlerName, lineAtOffset(offsets, routeMatch.index));
          }
          if (handler
            && (handler.kind === "function" || handler.kind === "method")) {
            calledIds.add(handler.id);
            addWire(routeNode.id, handler.id, "resolved");
          }
        }
      }
    }

    // Client HTTP calls -> route nodes.
    const httpCalls: Array<{ method?: string; path: string; index: number }> = [];
    const collectHttp = (
      pattern: RegExp,
      read: (match: RegExpExecArray) => { method?: string; path: string },
    ) => {
      pattern.lastIndex = 0;
      let httpMatch: RegExpExecArray | null;
      while ((httpMatch = pattern.exec(script)) !== null) {
        if (insideSpans(spans, httpMatch.index)) continue;
        const { method, path } = read(httpMatch);
        httpCalls.push({ method, path: normalizeRoutePath(path), index: httpMatch.index });
      }
    };
    const methodInOptions = (at: number): string | undefined => {
      const openParen = script.indexOf("(", at);
      if (openParen === -1) return undefined;
      const callText = script.slice(
        openParen, matchingBracketMasked(masked, openParen) + 1);
      return callText.match(/method\s*:\s*['"]([A-Za-z]+)['"]/)?.[1]?.toUpperCase();
    };
    collectHttp(HTTP_CALL_PATTERN, (m) => ({ method: m[1].toUpperCase(), path: m[2] }));
    collectHttp(FETCH_PATTERN, (m) => ({
      method: methodInOptions(m.index) ?? "GET", path: m[1],
    }));
    collectHttp(HTTP_WRAPPER_PATTERN, (m) => ({
      method: methodInOptions(m.index), path: m[2],
    }));
    collectHttp(HTTP_VERB_WRAPPER_PATTERN, (m) => ({
      method: m[1].toUpperCase(), path: m[2],
    }));
    for (const call of httpCalls) {
      const line = lineAtOffset(offsets, call.index);
      const owner = enclosingBlock(context, line);
      if (!owner) continue;
      if (!owner.node.sideEffects.includes("network")) {
        owner.node.sideEffects.push("network");
      }
      const exact = call.method
        ? pickRoute(routesByPath, call.path, call.method) : undefined;
      const paramMatch = exact
        ?? pickRoute(routesByKey, routeKey(call.path), call.method);
      let suffix: RouteNode | undefined;
      if (!paramMatch) {
        // Route longer than the call (call path is its suffix), or
        // call longer (a route path is the call's suffix); both
        // for the raw path and the parameter-erased key. Earliest
        // registered candidate wins, as the old linear scan did.
        const candidates: RouteNode[] = [];
        const addCandidate = (route: RouteNode | undefined) => {
          if (route && !candidates.includes(route)) candidates.push(route);
        };
        addCandidate(pickRoute(routesByPathSuffix, call.path, call.method));
        addCandidate(pickRoute(routesByKeySuffix, routeKey(call.path), call.method));
        for (const part of suffixesOf(call.path)) {
          addCandidate(pickRoute(routesByPath, part, call.method));
        }
        for (const part of suffixesOf(routeKey(call.path))) {
          addCandidate(pickRoute(routesByKey, part, call.method));
        }
        suffix = candidates.sort((a, b) => a.order - b.order)[0];
      }
      const target = exact ?? paramMatch ?? suffix;
      if (!target) continue;
      calledIds.add(target.node.id);
      addWire(owner.node.id, target.node.id, exact ? "resolved" : "guessed");
    }

    // Pinia useXStore() at setup top level belongs to the component.
    const storeUsePattern = /\b(use[A-Z][\w$]*Store)\s*\(/g;
    let storeUse: RegExpExecArray | null;
    while ((storeUse = storeUsePattern.exec(masked)) !== null) {
      const target = resolveName(storeUse[1]);
      if (!target || target.kind !== "store") continue;
      const owner = enclosingBlock(context, lineAtOffset(offsets, storeUse.index));
      if (!owner || owner.node.id === target.id) continue;
      calledIds.add(target.id);
      addWire(owner.node.id, target.id, "resolved");
    }

    // JSX handlers are external callers (the user poking the app).
    JSX_HANDLER_PATTERN.lastIndex = 0;
    let handlerMatch: RegExpExecArray | null;
    while ((handlerMatch = JSX_HANDLER_PATTERN.exec(masked)) !== null) {
      const target = resolveName(handlerMatch[1]);
      if (!target) continue;
      const external = externalNode(context, lineAtOffset(offsets, handlerMatch.index));
      addWire(external.id, target.id, "guessed");
      externalTargetIds.add(target.id);
    }

    // Vue template: event handlers and child component usage.
    if (file.path.endsWith(".vue")) {
      const template = vueTemplateBlock(file.text);
      const component = context.blocks
        .find((block) => block.node.kind === "component");
      if (template && component) {
        VUE_HANDLER_PATTERN.lastIndex = 0;
        while ((handlerMatch = VUE_HANDLER_PATTERN.exec(template.content)) !== null) {
          const expression = handlerMatch[1];
          let target: GraphNode | undefined;
          if (expression.includes(".")) {
            const [objectName, memberName] = expression.split(".");
            const storeFile = storeVars.get(objectName);
            if (storeFile) {
              target = pickCandidate(
                nodesByFileAndName.get(`${storeFile}\u0000${memberName}`));
            }
          } else {
            target = pickCandidate(
              nodesByFileAndName.get(`${file.path}\u0000${expression}`));
          }
          if (!target) continue;
          const line = lineAtOffset(
            lineOffsetsOf(file.text), template.startOffset + handlerMatch.index);
          const external = externalNode(context, line);
          addWire(external.id, target.id, "guessed");
          externalTargetIds.add(target.id);
        }
        const tagPattern = /<([A-Z][A-Za-z0-9]*|[a-z]+(?:-[a-z]+)+)[\s/>]/g;
        let tagMatch: RegExpExecArray | null;
        while ((tagMatch = tagPattern.exec(template.content)) !== null) {
          const tag = tagMatch[1];
          if (tag.startsWith("v-") || TEMPLATE_BUILTINS.has(tag)) continue;
          const name = pascalCase(tag);
          if (name === component.node.name) continue;
          const imported = resolveName(name);
          const target = imported?.kind === "component"
            ? imported
            : componentByName.get(name);
          if (!target) continue;
          calledIds.add(target.id);
          addWire(component.node.id, target.id,
            imported?.kind === "component" ? "resolved" : "guessed");
        }
      }
    }
  }

  // Entry points: exported blocks nobody calls, plus anything a
  // user action reaches. Components and stores keep their own rules.
  for (const context of contexts.values()) {
    for (const block of context.blocks) {
      if (externalTargetIds.has(block.node.id)) block.node.entryPoint = true;
      if (block.node.kind !== "function") continue;
      const handlerLike = /^(handle|on)[A-Z]/.test(block.node.name);
      if (block.exported && (handlerLike || !calledIds.has(block.node.id))) {
        block.node.entryPoint = true;
      }
    }
  }

  return {
    nodes, wires,
    filesScanned: files.length,
    indexMillis: Date.now() - started,
    skippedFiles: skippedFiles || undefined,
    notes: notes.length ? notes : undefined,
  };
}

// True when a call follows at offset: a plain ( or generic <T>(
// whose inside reads as types, not a comparison chain.
function isCallAt(masked: string, at: number): boolean {
  if (masked[at] === "(") return true;
  if (masked[at] !== "<") return false;
  // Bounded scan: a<b<c<... comparison chains must not rescan to
  // EOF for every identifier. Real generic argument lists fit.
  let depth = 0;
  let close = -1;
  const limit = Math.min(masked.length, at + 4096);
  for (let i = at; i < limit; i++) {
    if (masked.startsWith("=>", i)) { i++; continue; }
    if (masked[i] === "<") {
      depth++;
      if (depth > 32) return false; // comparison chain, not generics
    }
    else if (masked[i] === ">") {
      depth--;
      if (depth === 0) { close = i; break; }
    }
  }
  if (close === -1) return false;
  const after = skipSpace(masked, close + 1);
  if (masked[after] !== "(") return false;
  const inner = masked.slice(at + 1, close);
  return /^[\p{L}_$'"{\[(\s]/u.test(inner)
    && !/[+\-*/%!?]/.test(inner.replace(/=>/g, ""));
}
