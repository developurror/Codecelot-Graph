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
  columnAtOffset, consumeType, insideSpans, isGenericArgumentList,
  lineAtOffset, lineOffsetsOf, maskAndSpans, maskNonCode, maskSpans,
  matchingBracket, matchingBracketMasked, parseClassHeader,
  primeMaskCache, skipSpace, splitTopLevel,
  type NonCodeSpan,
} from "./lex.ts";
import { jsxTextSpans } from "./jsx.ts";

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

const ROUTE_PATTERN = /\b(?:app|router|server|fastify|hono|instance)\.(get|post|put|patch|delete|head|options|all)\s*\(\s*['"`]([^'"`]+)['"`]/g;
const IMPORT_PATTERN = /import\s+(?:type\s+)?(?:\{([^}]+)\}|\*\s+as\s+([\p{L}_$][\p{L}\p{N}_$]*)|([\p{L}_$][\p{L}\p{N}_$]*)(?:\s*,\s*(?:\{([^}]+)\}|\*\s+as\s+([\p{L}_$][\p{L}\p{N}_$]*)))?)\s+from\s+['"`]([^'"`]+)['"`]/gu;
const REEXPORT_PATTERN = /export\s+(type\s+)?\{([^}]+)\}\s+from\s+['"`]([^'"`]+)['"`]/g;
const REQUIRE_PATTERN = /(?:const|let|var)\s+(\{[^{}]*\}|[\p{L}_$][\p{L}\p{N}_$]*)\s*=\s*require\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/gu;
const JSX_HANDLER_PATTERN = /on[A-Z][A-Za-z]*=\{\s*(?:\([^)]*\)\s*=>\s*)?([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:\(|\})/gu;
const STORE_PATTERN = /(?:^|\n|;)\s*(export\s+)?const\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*=\s*defineStore\s*\(/gu;
const VUE_HANDLER_PATTERN = /(?:@|v-on:)[A-Za-z][\w-]*(?:\.[A-Za-z]+)*\s*=\s*"\s*(?:\([^)]*\)\s*=>\s*)?([\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)?)\s*(?:\(|"|$)/gu;
// Client HTTP call with a literal path: api.get('/posts'), axios.post(`...`)
const HTTP_CALL_PATTERN = /\b(?:axios|api|client|http|request)\.(get|post|put|patch|delete|head|options)\s*\(\s*['"`]([^'"`]+)['"`]/g;
// Wrapper helpers common in hand-rolled clients: requestJson('/posts'),
// apiJson('/login', { method: 'POST' }), fetchJson(...), httpGet(...).
const HTTP_WRAPPER_PATTERN = /\b(requestJson|apiJson|fetchJson|apiFetch|httpRequest|apiCall|request|api|client)\s*\(\s*['"`](\/[^'"`]*)['"`]/g;
const HTTP_VERB_WRAPPER_PATTERN = /\b(?:http|api|request)(Get|Post|Put|Patch|Delete|Head|Options)\s*\(\s*['"`]([^'"`]+)['"`]/g;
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

// Names a binding pattern binds: {a, b: c, d = 1, ...rest},
// [x, [y], {z}], plain names. Property keys and default-value
// identifiers are not bindings.
function bindingNamesOf(pattern: string): string[] {
  const text = pattern.trim().replace(/^\.\.\./, "").trim();
  if (text.startsWith("{") && text.endsWith("}")) {
    const names: string[] = [];
    for (const part of splitTopLevel(text.slice(1, -1), ",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith("...")) {
        names.push(...bindingNamesOf(trimmed));
        continue;
      }
      const colonParts = splitTopLevel(trimmed, ":");
      if (colonParts.length > 1) {
        names.push(...bindingNamesOf(
          colonParts.slice(1).join(":").split("=")[0]));
      } else {
        const name = trimmed.split("=")[0].trim()
          .match(/^[\p{L}_$][\p{L}\p{N}_$]*/u)?.[0];
        if (name) names.push(name);
      }
    }
    return names;
  }
  if (text.startsWith("[") && text.endsWith("]")) {
    const names: string[] = [];
    for (const part of splitTopLevel(text.slice(1, -1), ",")) {
      if (part.trim()) {
        names.push(...bindingNamesOf(part.split("=")[0]));
      }
    }
    return names;
  }
  const name = text.split("=")[0].trim()
    .match(/^[\p{L}_$][\p{L}\p{N}_$]*/u)?.[0];
  return name ? [name] : [];
}

// Split an object type body into members on top-level ; , or
// newlines. Commas inside generics, tuples, nested objects, and
// function-type parameters do not split; a continuation line
// starting with | or & belongs to the previous member.
export function splitTypeMembers(body: string): string[] {
  const masked = maskNonCode(body);
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < masked.length; i++) {
    if (masked.startsWith("=>", i)) { i++; continue; }
    const ch = masked[i];
    if ("([{<".includes(ch)) depth++;
    else if (")]}>".includes(ch)) depth = Math.max(0, depth - 1);
    else if ((ch === ";" || ch === "," || ch === "\n") && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  const members: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if ((trimmed.startsWith("|") || trimmed.startsWith("&"))
      && members.length > 0) {
      members[members.length - 1] += ` ${trimmed}`;
    } else {
      members.push(trimmed);
    }
  }
  return members;
}

// One object-type member as a named input: title: string,
// count?: number, 'aria-label': string, save(): void.
function typeMemberInput(part: string): BlockInput | undefined {
  const method = part.match(
    /^(?:readonly\s+)?(?:'([^']+)'|"([^"]+)"|([\p{L}_$][\p{L}\p{N}_$]*))(\?)?\s*(\([\s\S]*\))\s*:\s*([\s\S]+)$/u);
  if (method) {
    return {
      name: method[1] ?? method[2] ?? method[3],
      typeText: `${method[5]} => ${method[6].trim()}`,
      optional: method[4] === "?" || undefined,
    };
  }
  const field = part.match(
    /^(?:readonly\s+)?(?:'([^']+)'|"([^"]+)"|([\p{L}_$][\p{L}\p{N}_$]*))(\?)?\s*:\s*([\s\S]+)$/u);
  if (!field) return undefined;
  return {
    name: field[1] ?? field[2] ?? field[3],
    typeText: field[5].trim() || "unknown",
    optional: field[4] === "?" || undefined,
  };
}

// Props of a Vue component from defineProps, typed or runtime form.
// A named interface/type reference (defineProps<Props>()) returns a
// single props input here; indexFiles expands it once type
// declarations from every file are known.
function vueProps(scriptText: string): BlockInput[] {
  const masked = maskNonCode(scriptText);
  const typed = masked.match(/defineProps\s*</);
  if (typed && typed.index !== undefined) {
    const open = scriptText.indexOf("<", typed.index);
    const close = matchingBracketMasked(masked, open);
    const inner = scriptText.slice(open + 1, close).trim();
    if (inner.startsWith("{") && matchingBracket(inner, 0) === inner.length - 1) {
      return splitTypeMembers(inner.slice(1, -1))
        .map(typeMemberInput)
        .filter((input): input is BlockInput => input !== undefined);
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
        const name = (colon === -1 ? part : part.slice(0, colon)).trim()
          .replace(/^['"]|['"]$/g, "");
        const rest = colon === -1 ? "" : part.slice(colon + 1);
        const ctor = rest.match(/\b(String|Number|Boolean|Array|Object|Date)\b/)?.[1];
        const typeText = ctor ? ctor.toLowerCase() : "unknown";
        return { name, typeText: typeText === "array" ? "unknown[]" : typeText };
      })
      .filter((input) => input.name.length > 0);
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
  // Masked body for call scanning, with nested blocks and type
  // declarations blanked: a call belongs to the innermost node
  // containing it, never to every enclosing node as well.
  bodyText: string;
  bodyOffset: number; // offset of bodyText in the file
  bodyEnd: number; // offset just past the body
  declOffset: number; // offset where the declaration starts
  exported: boolean;
  paramNames: Set<string>;
  nameOffset: number;
}

// A class declaration or expression in a file. Classes are not
// nodes themselves (their methods are), but export resolution and
// new Svc() wiring need to know they exist and who owns methods.
interface ClassDecl {
  name?: string; // declared name, absent when anonymous
  ownerName: string; // name methods carry as ownerName
  // Binding the class is reachable through: declaration name,
  // assignment target (const Svc = class extends Base), or
  // "default" for export default class.
  bindingName?: string;
  declOffset: number;
}

interface FileContext {
  file: SourceFile;
  script: string;
  masked: string;
  spans: NonCodeSpan[];
  offsets: number[];
  blocks: FoundBlock[];
  classes: ClassDecl[];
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


// Regions of a file that are type syntax, not runnable code:
// interface/type declarations, annotations, and generic argument
// lists. Object-member indexing skips candidates inside them, so
// interface Props { onClose: () => Promise<void> } never becomes
// a method node, while a real () => undefined arrow in an object
// literal does. Declaration and annotation spans are also blanked
// from call scanning; generic spans are not, so db.select<T>()
// keeps its callee shape.
interface TypeSpan {
  start: number;
  end: number;
  kind: "decl" | "annotation" | "generic";
}

function typeSpansOf(
  script: string, masked: string, matchingClose: Int32Array,
): TypeSpan[] {
  const spans: TypeSpan[] = [];
  const add = (start: number, end: number, kind: TypeSpan["kind"]) => {
    if (end > start) spans.push({ start, end, kind });
  };
  let match: RegExpExecArray | null;

  // Interface declarations, at any nesting: after {, }, ;, or a
  // newline (inside a function, namespace, or module block).
  const interfacePattern =
    /(?:^|[\n;{}])[ \t]*(?:export\s+)?(?:declare\s+)?interface\s+[\p{L}_$][\p{L}\p{N}_$]*/gu;
  while ((match = interfacePattern.exec(masked)) !== null) {
    const declStart = match.index
      + match[0].search(/(?:export|declare|interface)\b/);
    let at = skipSpace(masked, match.index + match[0].length);
    if (masked[at] === "<") at = matchingBracketMasked(masked, at) + 1;
    // Heritage up to the body brace; braces inside generic
    // arguments are constraint types, not the body.
    let angleDepth = 0;
    let parenDepth = 0;
    for (let i = at; i < masked.length; i++) {
      if (masked.startsWith("=>", i)) { i++; continue; }
      const ch = masked[i];
      if (ch === "(" || ch === "[") parenDepth++;
      else if (ch === ")" || ch === "]") parenDepth--;
      else if (ch === "<" && parenDepth === 0) angleDepth++;
      else if (ch === ">" && angleDepth > 0) angleDepth--;
      else if (ch === "{" && angleDepth === 0 && parenDepth === 0) {
        add(declStart, matchingBracketMasked(masked, i) + 1, "decl");
        break;
      } else if (ch === ";" && angleDepth === 0) break;
    }
  }

  // Type aliases: type Name<T> = <type expression>.
  const typePattern =
    /(?:^|[\n;{}])[ \t]*(?:export\s+)?(?:declare\s+)?type\s+[\p{L}_$][\p{L}\p{N}_$]*/gu;
  while ((match = typePattern.exec(masked)) !== null) {
    const declStart = match.index
      + match[0].search(/(?:export|declare|type)\b/);
    let at = skipSpace(masked, match.index + match[0].length);
    if (masked[at] === "<") {
      at = skipSpace(masked, matchingBracketMasked(masked, at) + 1);
    }
    if (masked[at] !== "=" || masked[at + 1] === "=" || masked[at + 1] === ">") {
      continue;
    }
    add(declStart, consumeType(script, at + 1), "decl");
  }

  // Variable annotations: const cfg: { onTap: () => void } = ...
  const varPattern = /\b(?:const|let|var)\s+/g;
  while ((match = varPattern.exec(masked)) !== null) {
    let at = match.index + match[0].length;
    for (;;) {
      at = skipSpace(masked, at);
      if (masked[at] === "{" || masked[at] === "[") {
        at = (matchingClose[at] ?? matchingBracketMasked(masked, at)) + 1;
      } else {
        const ident = masked.slice(at).match(/^[\p{L}_$][\p{L}\p{N}_$]*/u);
        if (!ident) break;
        at += ident[0].length;
      }
      at = skipSpace(masked, at);
      if (masked[at] === "!" && masked[at + 1] !== "=") at++;
      at = skipSpace(masked, at);
      if (masked[at] === ":") {
        const typeEnd = consumeType(script, at + 1);
        add(at, typeEnd, "annotation");
        at = typeEnd;
      }
      // Skip the initializer to a possible next declarator.
      at = skipSpace(masked, at);
      if (masked[at] === ",") { at++; continue; }
      if (masked[at] !== "=" || masked[at + 1] === "="
        || masked[at + 1] === ">") break;
      at++;
      const initializerLimit = Math.min(masked.length, at + 8192);
      while (at < initializerLimit) {
        const ch = masked[at];
        if ("([{".includes(ch) && matchingClose[at] > at) {
          at = matchingClose[at] + 1;
          continue;
        }
        if (")]}".includes(ch)) break;
        if (ch === "," || ch === ";") break;
        at++;
      }
      if (masked[at] !== ",") break;
      at++;
    }
  }

  // Parameter and return annotations. A paren pair is a parameter
  // list when an arrow, a body brace after a non-control name, or
  // a return annotation follows it; call arguments and control
  // headers (if/for/while) are not, so ternary colons inside them
  // never become annotations.
  const controlWords = new Set([
    "if", "for", "while", "switch", "catch", "with",
  ]);
  for (let open = masked.indexOf("("); open !== -1;
    open = masked.indexOf("(", open + 1)) {
    const close = matchingClose[open];
    if (close === undefined || close < 0) continue;
    const after = skipSpace(masked, close + 1);
    const colonInside = masked.indexOf(":", open);
    const hasColonInside = colonInside !== -1 && colonInside < close;
    let isParams = masked.startsWith("=>", after) && hasColonInside;
    if (!isParams && masked[after] === ":") {
      const typeEnd = consumeType(script, after + 1);
      const afterType = skipSpace(masked, typeEnd);
      if (masked.startsWith("=>", afterType) || masked[afterType] === "{"
        || masked[afterType] === ";") {
        isParams = true;
        add(after, typeEnd, "annotation");
      }
    }
    if (!isParams && (masked[after] === "{" || masked[after] === ";")) {
      let prev = open - 1;
      while (prev >= 0 && /\s/.test(masked[prev])) prev--;
      const prevWord = masked.slice(Math.max(0, prev - 30), prev + 1)
        .match(/([\p{L}_$][\p{L}\p{N}_$]*)$/u)?.[1];
      if (masked[after] === "{" && prevWord === "function") {
        isParams = true;
      } else if (prevWord && !controlWords.has(prevWord)) {
        // Overload or interface method signature: name(params);
        // preceded by a member position, not a call statement.
        let nameStart = prev + 1 - prevWord.length;
        if (masked[nameStart - 1] === "#") nameStart--;
        let before = nameStart - 1;
        while (before >= 0 && /\s/.test(masked[before])) before--;
        const beforeChar = masked[before] ?? "";
        const beforeWord = masked.slice(Math.max(0, before - 30), before + 1)
          .match(/([\p{L}_$][\p{L}\p{N}_$]*)$/u)?.[1];
        isParams = beforeChar === "" || "{,;}".includes(beforeChar)
          || (masked[after] === "{" && "=:(,".includes(beforeChar))
          || (beforeWord !== undefined && [
            "function", "async", "static", "get", "set", "public",
            "private", "protected", "abstract", "override", "export",
            "default", "declare", "accessor", "return",
          ].includes(beforeWord));
      }
    }
    if (!isParams || !hasColonInside) continue;
    // Annotation colon of each top-level parameter segment, before
    // any top-level default value.
    let segmentStart = open + 1;
    const segments: Array<[number, number]> = [];
    let depth = 0;
    for (let i = open + 1; i < close; i++) {
      if (masked.startsWith("=>", i)) { i++; continue; }
      const ch = masked[i];
      if ("([{".includes(ch) && matchingClose[i] > i
        && matchingClose[i] < close) {
        i = matchingClose[i];
        continue;
      }
      if (ch === "<") depth++;
      else if (ch === ">") depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) {
        segments.push([segmentStart, i]);
        segmentStart = i + 1;
      }
    }
    segments.push([segmentStart, close]);
    for (const [start, end] of segments) {
      let innerDepth = 0;
      let sawQuestion = false;
      for (let i = start; i < end; i++) {
        if (masked.startsWith("=>", i)) { i++; continue; }
        const ch = masked[i];
        if ("([{<".includes(ch)) innerDepth++;
        else if (")]}>".includes(ch)) innerDepth--;
        else if (innerDepth === 0 && ch === "?") sawQuestion = true;
        else if (innerDepth === 0 && ch === "=" && masked[i + 1] !== ">") break;
        else if (innerDepth === 0 && ch === ":" && !sawQuestion) {
          add(i, Math.min(consumeType(script, i + 1), end), "annotation");
          break;
        } else if (innerDepth === 0 && ch === ":") {
          // Optional parameter name?: Type — the ? belongs to the
          // name when a colon follows it directly.
          const before = masked.slice(start, i).trimEnd();
          if (before.endsWith("?")) {
            add(i, Math.min(consumeType(script, i + 1), end), "annotation");
          }
          break;
        }
      }
    }
  }

  // Generic argument/parameter lists: defineProps<{ ... }>(),
  // select<{ id?: string }>(), class Repo<T extends { ... }>.
  const genericPattern = /(?<![\w$])[A-Za-z_$][\w$]*\s*</g;
  while ((match = genericPattern.exec(masked)) !== null) {
    const open = match.index + match[0].length - 1;
    let depth = 0;
    let close = -1;
    const limit = Math.min(masked.length, open + 4096);
    for (let i = open; i < limit; i++) {
      if (masked.startsWith("=>", i)) { i++; continue; }
      if (masked[i] === "<") depth++;
      else if (masked[i] === ">") {
        depth--;
        if (depth === 0) { close = i; break; }
      }
    }
    if (close === -1) continue;
    const after = skipSpace(masked, close + 1);
    const afterChar = masked[after] ?? "";
    const afterWord = masked.slice(after).match(/^[a-z]+/)?.[0];
    if (!"({;,)]}:=|&".includes(afterChar)
      && afterWord !== "extends" && afterWord !== "implements") continue;
    const inner = script.slice(open + 1, close);
    if (inner.includes("{")
      && (isGenericArgumentList(inner) || /\bextends\b/.test(inner))) {
      add(open, close + 1, "generic");
    }
  }

  // Casts: value as { onTap: () => void }, satisfies Config.
  const castPattern = /\b(?:as|satisfies)\s+/g;
  while ((match = castPattern.exec(masked)) !== null) {
    const before = masked.slice(Math.max(0, match.index - 24), match.index);
    if (/\.\s*$/.test(before)
      || /\b(?:const|let|var|function|class)\s+$/.test(before)) continue;
    add(match.index, consumeType(script, match.index + match[0].length),
      "annotation");
  }

  return spans.sort((a, b) => a.start - b.start || a.end - b.end);
}

// Merge overlapping type spans into a disjoint union for
// containment checks; the unmerged list stays for blanking by kind.
function mergeTypeSpans(spans: TypeSpan[]): TypeSpan[] {
  const merged: TypeSpan[] = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    const last = merged[merged.length - 1];
    if (last && span.start <= last.end) {
      last.end = Math.max(last.end, span.end);
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

// True when offset sits inside a merged type span.
function insideTypeSpans(spans: TypeSpan[], offset: number): boolean {
  let lo = 0;
  let hi = spans.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].start <= offset) { candidate = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return candidate >= 0 && offset < spans[candidate].end;
}

// Blank ranges (relative to text) preserving length and newlines.
function blankRanges(
  text: string, ranges: Array<{ start: number; end: number }>,
): string {
  if (ranges.length === 0) return text;
  return maskSpans(text, ranges.map((range) => ({
    start: Math.max(0, range.start),
    end: Math.min(text.length, range.end),
    kind: "string" as const,
  })));
}

// Offset just past an async keyword when it introduces an arrow or
// function expression, in every spacing: async() =>, async () =>,
// async x =>, async<T>(x: T) =>, async function. Returns at
// unchanged when async is a plain identifier or call target; the
// caller's body check (=> must follow the parameters) is what
// separates async() => from a call to a function named async.
function consumeAsync(masked: string, at: number): number {
  if (!masked.startsWith("async", at)) return at;
  const after = at + "async".length;
  const next = masked[after] ?? "";
  if (/[\p{L}\p{N}_$]/u.test(next)) return at; // asyncFoo identifier
  if (next === "(" || next === "<") return after;
  if (/\s/.test(next)) {
    const skipped = skipSpace(masked, after);
    if (masked[skipped] === "(" || masked[skipped] === "<") return skipped;
    const word = masked.slice(skipped)
      .match(/^[\p{L}_$][\p{L}\p{N}_$]*/u)?.[0];
    if (word === "function") return skipped;
    if (word && masked.startsWith(
      "=>", skipSpace(masked, skipped + word.length))) {
      return skipped;
    }
  }
  return at;
}

// Find function, method, store, and component blocks in one file.
// script is the file text with Vue template/style blanked out.
function findBlocks(
  file: SourceFile, script: string, masked: string,
): { blocks: FoundBlock[]; classes: ClassDecl[] } {
  const offsets = lineOffsetsOf(script);
  const blocks: FoundBlock[] = [];
  const classes: ClassDecl[] = [];
  const classBodyBraces = new Set<number>();
  const seenNameOffsets = new Set<number>();

  // Bracket stack top and enclosing { offset for every position,
  // computed once so candidate checks stay linear.
  const stackTopAt = new Array<string>(masked.length).fill("");
  const enclosingBraceAt = new Int32Array(masked.length).fill(-1);
  const matchingClose = new Int32Array(masked.length).fill(-1);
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
        if (popped) matchingClose[popped.at] = i;
        if (popped?.ch === "{") braceStack.pop();
      }
    }
  }

  // Type syntax regions: member candidates inside them are not
  // methods, and declaration/annotation regions are blanked from
  // call scanning. Class field annotations join the list during
  // the class walk, before object members are scanned.
  const typeSpans = typeSpansOf(script, masked, matchingClose);
  const initialTypeSpanCount = typeSpans.length;
  let mergedTypeSpans = mergeTypeSpans(typeSpans);
  const scanMasked = maskSpans(masked, typeSpans
    .filter((span) => span.kind !== "generic")
    .map((span) => ({ ...span, kind: "string" as const })));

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
    const bodyText = scanMasked.slice(options.body.textStart, options.body.end);
    const sideEffects = SIDE_EFFECT_HINTS
      .filter(([hint]) => hint.test(bodyText))
      .map(([, label]) => label);
    blocks.push({
      exported: options.exported,
      bodyText,
      bodyOffset: options.body.textStart,
      bodyEnd: options.body.end,
      declOffset: options.declOffset,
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

  // Arrow or function expression at an offset, in every spacing:
  // async() =>, async x =>, <T>(x: T) =>, async function() {}.
  // Undefined when the value is a call or another expression; the
  // => / body check is what separates an arrow from async().
  const readCallable = (
    at: number,
  ): { paramText: string; body: BodySpan } | undefined => {
    let valueAt = consumeAsync(masked, skipSpace(masked, at));
    if (/^function\b/.test(masked.slice(valueAt))) {
      let fnAt = skipSpace(masked, valueAt + "function".length);
      if (masked[fnAt] === "*") fnAt = skipSpace(masked, fnAt + 1);
      const innerName = masked.slice(fnAt)
        .match(/^[\p{L}_$][\p{L}\p{N}_$]*/u);
      if (innerName) fnAt = skipSpace(masked, fnAt + innerName[0].length);
      if (masked[fnAt] === "<") {
        fnAt = skipSpace(masked, matchingBracketMasked(masked, fnAt) + 1);
      }
      if (masked[fnAt] !== "(") return undefined;
      const { paramText, after } = readParams(fnAt);
      const body = readBody(masked, script, after, false);
      return body ? { paramText, body } : undefined;
    }
    if (masked[valueAt] === "<") {
      // Generic arrow: <T,>(x: T) => x, async<T>(x: T) => x
      const afterGeneric = skipSpace(
        masked, matchingBracketMasked(masked, valueAt) + 1);
      if (masked[afterGeneric] !== "(") return undefined;
      valueAt = afterGeneric;
    }
    if (masked[valueAt] === "(") {
      const { paramText, after } = readParams(valueAt);
      const body = readBody(masked, script, after, true);
      return body ? { paramText, body } : undefined;
    }
    const single = masked.slice(valueAt)
      .match(/^([\p{L}_$][\p{L}\p{N}_$]*)\s*=>/u);
    if (single) {
      const body = readBody(
        masked, script, valueAt + single[1].length, true);
      return body ? { paramText: single[1], body } : undefined;
    }
    return undefined;
  };

  // Arrow/function wrapped in a React HOC: memo((props) => ...),
  // React.forwardRef((props, ref) => ...), memo<Props>(...),
  // nested memo(forwardRef(...)). The wrapped callable is the
  // node; memo(ExistingComponent) has no arrow to index.
  const readCallableOrHoc = (
    at: number,
  ): { paramText: string; body: BodySpan } | undefined => {
    const direct = readCallable(at);
    if (direct) return direct;
    let valueAt = skipSpace(masked, at);
    const wrapper = masked.slice(valueAt).match(
      /^(?:React\s*\.\s*)?(?:memo|forwardRef)\b/);
    if (!wrapper) return undefined;
    valueAt = skipSpace(masked, valueAt + wrapper[0].length);
    if (masked[valueAt] === "<") {
      valueAt = skipSpace(
        masked, matchingBracketMasked(masked, valueAt) + 1);
    }
    if (masked[valueAt] !== "(") return undefined;
    return readCallableOrHoc(valueAt + 1);
  };

  // 1. Function declarations, including nested ones and generators.
  const functionPattern =
    /(?:^|\n|;|\{|\})([ \t]*)(export\s+)?(default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([\p{L}_$][\p{L}\p{N}_$]*)/gu;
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
  // The => check is what keeps const x = (a + b) from indexing,
  // and async() => indexes while a call to async() does not.
  const constPattern =
    /(?:^|\n|;|\{|\})([ \t]*)(export\s+)?(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*)/gu;
  while ((match = constPattern.exec(masked)) !== null) {
    const name = match[3];
    const nameOffset = match.index + match[0].length - name.length;
    let at = skipSpace(masked, match.index + match[0].length);
    if (masked[at] === ":") {
      // Type annotation between the name and the =.
      at = skipSpace(masked, consumeType(script, at + 1));
    }
    if (masked[at] !== "=" || masked[at + 1] === "=" || masked[at + 1] === ">") continue;
    const callable = readCallableOrHoc(at + 1);
    if (!callable) continue;
    addBlock({
      name, nameOffset,
      declOffset: match.index + match[0].search(/\S/),
      kind: "function", paramText: callable.paramText, body: callable.body,
      exported: Boolean(match[2]),
    });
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
  const objectOwnerCache = new Map<number, string | undefined>();
  const objectOwnerOf = (braceAt: number): string | undefined => {
    if (objectOwnerCache.has(braceAt)) return objectOwnerCache.get(braceAt);
    const owner = objectOwnerUncached(braceAt);
    objectOwnerCache.set(braceAt, owner);
    return owner;
  };
  const objectOwnerUncached = (braceAt: number): string | undefined => {
    const before = masked.slice(Math.max(0, braceAt - 240), braceAt);
    if (/(?:^|[\n;{}])\s*export\s+default\s*$/.test(before)) {
      return "default";
    }
    // const cfg: { onTap: () => void } = { ... } — the annotation
    // holds its own =, so anchor on the declaration keyword.
    const assigned = before.match(
      /(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*)\b[^;]*=\s*$/u)
      ?? before.match(/([\p{L}_$][\p{L}\p{N}_$]*)\s*(?::[^=]*)?=\s*(?:async\s*)?$/u)
      ?? before.match(/([\p{L}_$][\p{L}\p{N}_$]*)\s*:\s*$/u);
    return assigned?.[1];
  };

  // 4. Class methods and arrow-function fields, including
  // decorated members and generic classes whose constraints hold
  // object or function types.
  const classPattern = /\bclass\b/g;
  while ((match = classPattern.exec(masked)) !== null) {
    // obj.class, { class: 1 }, and { class() {} } are not classes.
    let prev = match.index - 1;
    while (prev >= 0 && /\s/.test(masked[prev])) prev--;
    if (masked[prev] === ".") continue;
    const header = parseClassHeader(masked, match.index);
    if (header.bodyBrace === -1) continue;
    const afterKeyword = skipSpace(masked, match.index + "class".length);
    if (!header.name && masked[afterKeyword] !== "<"
      && masked[afterKeyword] !== "{"
      && !/^(?:extends|implements)\b/.test(masked.slice(afterKeyword))) {
      continue;
    }
    // Owner: the declared name, else the binding an anonymous
    // class expression is assigned to (const Svc = class extends
    // Base), else "default" for export default class.
    const beforeClass = masked.slice(
      Math.max(0, match.index - 160), match.index);
    const bindingName = header.name
      ?? (/(?:^|[\n;{}])\s*export\s+default\s+(?:abstract\s+)?$/
        .test(beforeClass) ? "default" : undefined)
      ?? beforeClass.match(
        /(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*)(?:\s*:[^=]*)?=\s*$/u)?.[1]
      ?? beforeClass.match(
        /([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:=|:)\s*$/u)?.[1];
    const className = header.name ?? bindingName ?? "anonymous";
    classes.push({
      name: header.name, ownerName: className, bindingName,
      declOffset: match.index,
    });
    const bodyBrace = header.bodyBrace;
    classBodyBraces.add(bodyBrace);
    const bodyClose = matchingBracketMasked(masked, bodyBrace);
    let i = bodyBrace + 1;
    while (i < bodyClose) {
      i = skipSpace(masked, i);
      if (masked[i] === ";") { i++; continue; }
      if (i >= bodyClose) break;
      const memberStart = i;
      let isAbstract = false;
      // Decorators and modifiers, in either order:
      // @log private save(), @log() async load(), @ns.dec run().
      for (;;) {
        i = skipSpace(masked, i);
        if (masked[i] === "@") {
          i = skipSpace(masked, i + 1);
          const decorator = masked.slice(i).match(
            /^[\p{L}_$][\p{L}\p{N}_$]*(?:\s*\.\s*[\p{L}_$][\p{L}\p{N}_$]*)*/u);
          if (!decorator) break;
          i += decorator[0].length;
          i = skipSpace(masked, i);
          if (masked[i] === "<") {
            const genericClose = matchingBracketMasked(masked, i);
            if (masked[skipSpace(masked, genericClose + 1)] === "(") {
              i = skipSpace(masked, genericClose + 1);
            }
          }
          if (masked[i] === "(") {
            i = matchingBracketMasked(masked, i) + 1;
          }
          continue;
        }
        const modifier = masked.slice(i).match(
          /^(private|public|protected|readonly|abstract|override|static|accessor|async|declare|get|set)\s+/);
        if (!modifier) break;
        if (modifier[1] === "abstract" || modifier[1] === "declare") {
          isAbstract = true;
        }
        i += modifier[0].length;
      }
      if (masked[i] === "*") i = skipSpace(masked, i + 1);
      // Quoted member names: 'save'() {}, "load" = () => {}.
      // The masked text blanks the quotes, so read the original.
      let memberName: string | undefined;
      let nameOffset = i;
      if (script[i] === "'" || script[i] === '"') {
        const quoted = script.slice(i).match(/^'([^']+)'|^"([^"]+)"/);
        if (quoted) {
          memberName = quoted[1] ?? quoted[2];
          i += quoted[0].length;
        }
      }
      if (memberName === undefined) {
        const nameMatch = masked.slice(i).match(
          /^(#[\p{L}_$][\p{L}\p{N}_$]*|[\p{L}_$][\p{L}\p{N}_$]*)/u);
        if (!nameMatch) {
          i = skipMember(masked, i, bodyClose);
          if (i <= memberStart) i = memberStart + 1;
          continue;
        }
        memberName = nameMatch[1];
        nameOffset = i;
        i += memberName.length;
      }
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
      // Arrow-function field: handler = async(event) => { ... }
      let fieldAt = i;
      if (masked[fieldAt] === ":") {
        const typeEnd = consumeType(script, fieldAt + 1);
        typeSpans.push({ start: fieldAt, end: typeEnd, kind: "annotation" });
        fieldAt = skipSpace(masked, typeEnd);
      }
      if (masked[fieldAt] === "=" && masked[fieldAt + 1] !== ">"
        && !isAbstract) {
        const callable = readCallableOrHoc(fieldAt + 1);
        if (callable) {
          addBlock({
            name: memberName.replace(/^#/, ""), nameOffset,
            declOffset: memberStart, kind: "method",
            paramText: callable.paramText, body: callable.body,
            exported: false, ownerName: className,
          });
          i = callable.body.end;
          continue;
        }
      }
      // Skip the rest of this member.
      i = skipMember(masked, i, bodyClose);
      if (i <= memberStart) i = memberStart + 1;
    }
  }
  mergedTypeSpans = mergeTypeSpans(typeSpans);

  // 5. Object methods and property functions:
  // const api = { list() {}, get: async() => {}, fetch: function() {} }
  // Candidates inside type syntax (interface/type/annotation/
  // generic spans) are function-type props, not methods; a real
  // arrow returning undefined or null in an object literal is.
  const handleObjectMember = (
    name: string, nameOffset: number, afterName: number,
  ) => {
    if (NOT_CALLS.has(name) || seenNameOffsets.has(nameOffset)) return;
    if (insideTypeSpans(mergedTypeSpans, nameOffset)) return;
    if (stackTopAt[nameOffset] !== "{") return;
    const braceAt = enclosingBraceAt[nameOffset];
    // Direct class members belong to the class walk above.
    if (classBodyBraces.has(braceAt)) return;
    // Previous significant character must open a member position.
    let prev = nameOffset - 1;
    while (prev >= 0 && /\s/.test(masked[prev])) prev--;
    const prevChar = masked[prev] ?? "";
    let declOffset = nameOffset;
    if (!"{,;}".includes(prevChar)) {
      const prevWord = masked.slice(Math.max(0, prev - 12), prev + 1)
        .match(/(async|get|set|static|\*)$/)?.[1];
      if (!prevWord) return;
      declOffset = prev + 1 - prevWord.length;
    }
    let at = skipSpace(masked, afterName);
    if (masked[at] === "?") at = skipSpace(masked, at + 1);
    if (masked[at] === "<") {
      const genericClose = matchingBracketMasked(masked, at);
      if (masked[skipSpace(masked, genericClose + 1)] === "(") {
        at = genericClose + 1;
      }
      at = skipSpace(masked, at);
    }
    if (masked[at] === "(") {
      // Method shorthand. A body must follow; signatures end
      // with ; or } instead (and type spans already skipped).
      const { paramText, after } = readParams(at);
      const body = readBody(masked, script, after, false);
      if (!body) return;
      addBlock({
        name, nameOffset, declOffset, kind: "method",
        paramText, body, exported: false,
        ownerName: braceAt >= 0 ? objectOwnerOf(braceAt) : undefined,
      });
      return;
    }
    if (masked[at] === ":") {
      const callable = readCallableOrHoc(at + 1);
      if (!callable) return;
      addBlock({
        name, nameOffset, declOffset, kind: "method",
        paramText: callable.paramText, body: callable.body,
        exported: false,
        ownerName: braceAt >= 0 ? objectOwnerOf(braceAt) : undefined,
      });
    }
  };
  const memberPattern = /(?<![\p{L}\p{N}_$])([\p{L}_$][\p{L}\p{N}_$]*)(?=\s*(?:\(|<|:))/gu;
  while ((match = memberPattern.exec(masked)) !== null) {
    handleObjectMember(match[1], match.index, match.index + match[1].length);
  }
  // Quoted keys: { 'save-item': () => {}, "load"() {} }
  const quotedMemberPattern = /'([^'\n]+)'|"([^"\n]+)"/g;
  while ((match = quotedMemberPattern.exec(script)) !== null) {
    const afterName = match.index + match[0].length;
    const at = skipSpace(masked, afterName);
    if (masked[at] !== "(" && masked[at] !== ":") continue;
    handleObjectMember(match[1] ?? match[2], match.index, afterName);
  }

  // 6. Export default arrow / anonymous function: a node named
  // "default", so import main from './a'; main() wires to it and
  // the probe finds it as exports.default. Named declarations and
  // classes already have their own nodes/methods; an identifier
  // resolves through the export registry in indexFiles.
  const defaultPattern = /(?:^|[\n;{}])[ \t]*export\s+default\s+/g;
  while ((match = defaultPattern.exec(masked)) !== null) {
    const declOffset = match.index + match[0].search(/export\b/);
    const at = match.index + match[0].length;
    const valueAt = consumeAsync(masked, at);
    if (/^class\b/.test(masked.slice(valueAt))) continue;
    if (/^function\b/.test(masked.slice(valueAt))) {
      let fnAt = skipSpace(masked, valueAt + "function".length);
      if (masked[fnAt] === "*") fnAt = skipSpace(masked, fnAt + 1);
      if (/^[\p{L}_$]/u.test(masked[fnAt] ?? "")) continue; // named
    }
    const callable = readCallableOrHoc(at);
    if (!callable) continue;
    addBlock({
      name: "default", nameOffset: declOffset, declOffset,
      kind: "function", paramText: callable.paramText,
      body: callable.body, exported: true, defaultExport: true,
    });
  }

  // 7. Vue component node: named from the filename, props as inputs.
  if (file.path.endsWith(".vue")) {
    const name = componentNameOf(file.path);
    const scriptBlock = vueScriptBlocks(file.text)[0];
    const isView = /(^|\/)views\//.test(file.path) || name === "App";
    const startOffset = scriptBlock?.startOffset ?? 0;
    blocks.push({
      exported: true,
      bodyText: masked,
      bodyOffset: 0,
      bodyEnd: masked.length,
      declOffset: startOffset,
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

  // Innermost attribution: blank each block's immediate nested
  // blocks (and late class-field annotations) out of its scan
  // text, so a call inside a nested function, arrow, object
  // method, or store action wires from that node only, not from
  // every enclosing node too. Side effects follow the same rule.
  {
    const sorted = [...blocks].sort((a, b) =>
      a.declOffset - b.declOffset || b.bodyEnd - a.bodyEnd);
    const children = new Map<FoundBlock, FoundBlock[]>();
    const stack: FoundBlock[] = [];
    for (const block of sorted) {
      while (stack.length > 0
        && (stack[stack.length - 1].bodyEnd <= block.declOffset
          || stack[stack.length - 1].declOffset >= block.declOffset)) {
        stack.pop();
      }
      const parent = stack[stack.length - 1];
      if (parent && block.bodyEnd <= parent.bodyEnd
        && block.declOffset > parent.declOffset) {
        const list = children.get(parent) ?? [];
        list.push(block);
        children.set(parent, list);
      }
      stack.push(block);
    }
    // Only class-field annotations arrived after scanMasked was
    // built; the rest are already blanked in every body text.
    const annotations = typeSpans.slice(initialTypeSpanCount)
      .filter((span) => span.kind === "annotation")
      .sort((a, b) => a.start - b.start);
    for (const block of blocks) {
      if (block.node.kind === "component") continue;
      const ranges = (children.get(block) ?? []).map((child) => ({
        start: child.declOffset - block.bodyOffset,
        end: child.bodyEnd - block.bodyOffset,
      }));
      // Class-field annotations were recorded after scanMasked
      // was built; blank any that fall inside this body.
      let lo = 0;
      let hi = annotations.length - 1;
      let first = annotations.length;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (annotations[mid].start >= block.bodyOffset) {
          first = mid;
          hi = mid - 1;
        } else lo = mid + 1;
      }
      for (let i = first; i < annotations.length
        && annotations[i].start < block.bodyEnd; i++) {
        ranges.push({
          start: annotations[i].start - block.bodyOffset,
          end: annotations[i].end - block.bodyOffset,
        });
      }
      if (first > 0 && annotations[first - 1].end > block.bodyOffset) {
        ranges.push({
          start: annotations[first - 1].start - block.bodyOffset,
          end: annotations[first - 1].end - block.bodyOffset,
        });
      }
      block.bodyText = blankRanges(block.bodyText, ranges);
      block.node.sideEffects = SIDE_EFFECT_HINTS
        .filter(([hint]) => hint.test(block.bodyText))
        .map(([, label]) => label);
    }
  }
  return { blocks, classes };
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
      for (const binding of parseBindingList(namedList)) {
        map.set(binding.exported,
          { file: target, original: binding.source });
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

// One binding in an import/export list: "a", "a as b",
// "default as b", "'a-b' as ab", "type Foo".
function parseBindingList(
  list: string,
): Array<{ source: string; exported: string; typeOnly: boolean }> {
  const bindings = [];
  for (const part of list.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const typeOnly = /^type\s+(?!as\b)/.test(trimmed);
    const text = typeOnly ? trimmed.replace(/^type\s+/, "") : trimmed;
    const binding = text.match(
      /^(?:'([^']+)'|"([^"]+)"|([\p{L}_$][\p{L}\p{N}_$]*))(?:\s+as\s+(?:'([^']+)'|"([^"]+)"|([\p{L}_$][\p{L}\p{N}_$]*)))?$/u);
    if (!binding) continue;
    const source = binding[1] ?? binding[2] ?? binding[3];
    bindings.push({
      source,
      exported: binding[4] ?? binding[5] ?? binding[6] ?? source,
      typeOnly,
    });
  }
  return bindings;
}

// Everything a file exports, for resolving imports through
// aliases, defaults, and barrels:
//   export { helper as assist }        local alias
//   export { helper } from './a'       re-export
//   export * from './a'                star barrel (no default)
//   export * as ns from './a'          namespace re-export
//   export default helper              default local binding
//   export function/const/class Name   declared export
interface ExportInfo {
  local: Map<string, string>; // exported name -> local binding
  reexport: Map<string, ImportInfo>;
  star: string[]; // files re-exported with export *
  starAs: Map<string, string>; // exported name -> namespace file
  declared: Set<string>; // exported declaration names
  defaultLocal?: string;
  hasDefault: boolean;
}

function exportInfoOf(
  context: FileContext, knownPaths: Set<string>,
): ExportInfo {
  const info: ExportInfo = {
    local: new Map(), reexport: new Map(), star: [],
    starAs: new Map(), declared: new Set(), hasDefault: false,
  };
  const { script, spans } = context;
  let match: RegExpExecArray | null;

  REEXPORT_PATTERN.lastIndex = 0;
  while ((match = REEXPORT_PATTERN.exec(script)) !== null) {
    if (insideSpans(spans, match.index)) continue;
    const target = resolveImportSource(match[3], context.file.path, knownPaths);
    if (!target) continue;
    for (const binding of parseBindingList(match[2])) {
      if (match[1] || binding.typeOnly) {
        info.declared.add(binding.exported);
        continue;
      }
      info.reexport.set(binding.exported,
        { file: target, original: binding.source });
    }
  }

  const starPattern =
    /\bexport\s+(type\s+)?\*\s+(?:as\s+([\p{L}_$][\p{L}\p{N}_$]*)\s+)?from\s+['"`]([^'"`]+)['"`]/gu;
  while ((match = starPattern.exec(script)) !== null) {
    if (insideSpans(spans, match.index) || match[1]) continue;
    const target = resolveImportSource(match[3], context.file.path, knownPaths);
    if (!target) continue;
    if (match[2]) info.starAs.set(match[2], target);
    else info.star.push(target);
  }

  const localPattern = /\bexport\s+(type\s+)?\{([^}]+)\}(?!\s*from\b)/g;
  while ((match = localPattern.exec(script)) !== null) {
    if (insideSpans(spans, match.index)) continue;
    for (const binding of parseBindingList(match[2])) {
      if (match[1] || binding.typeOnly) {
        info.declared.add(binding.exported);
        continue;
      }
      info.local.set(binding.exported, binding.source);
      if (binding.exported === "default") {
        info.defaultLocal = binding.source;
        info.hasDefault = true;
      }
    }
  }

  const declaredPattern =
    /(?:^|[\n;{}])[ \t]*export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\s*\*?|const|let|var|class|enum|interface|type)\s+([\p{L}_$][\p{L}\p{N}_$]*)/gmu;
  while ((match = declaredPattern.exec(script)) !== null) {
    if (insideSpans(spans, match.index)) continue;
    info.declared.add(match[1]);
  }

  if (/\bexport\s+default\b/.test(context.masked)) info.hasDefault = true;
  const defaultIdent = context.masked.match(
    /\bexport\s+default\s+\(?([\p{L}_$][\p{L}\p{N}_$]*)\)?\s*(?:;|\n|$)/u);
  if (defaultIdent
    && !["function", "class", "async", "abstract"].includes(defaultIdent[1])) {
    info.defaultLocal = defaultIdent[1];
  }

  // CommonJS: exports.save = ..., module.exports = helper.
  for (const common of context.masked.matchAll(
    /\bexports\.([\p{L}_$][\p{L}\p{N}_$]*)\s*=/gu)) {
    info.declared.add(common[1]);
  }
  const moduleExports = context.masked.match(
    /\bmodule\.exports\s*=\s*\(?([\p{L}_$][\p{L}\p{N}_$]*)\)?\s*(?:;|\n|$)/u);
  if (moduleExports) {
    info.hasDefault = true;
    info.defaultLocal = moduleExports[1];
  } else if (/\bmodule\.exports\s*=/.test(context.masked)) {
    info.hasDefault = true;
  }
  return info;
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
// masked script; the first argument is the path and is skipped,
// except router.route(path).get(...) chain calls where every
// argument is middleware/handler (skipFirstArg false). Array
// arguments flatten in order. Named handlers keep their name,
// factory calls keep "name()", inline arrows/functions read
// "handler (inline)".
export function parseRouteHandlerChain(
  masked: string, callOpen: number, skipFirstArg = true,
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
  for (const arg of args.slice(skipFirstArg ? 1 : 0)) describe(arg);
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
    let { masked, spans } = maskAndSpans(script);
    // JSX text children are prose, not code: mask them so
    // "don't call helper() it's fine" never wires, while tags
    // and {expressions} stay visible. Only files that can hold
    // JSX pay for the scan.
    if (/\.(?:tsx|jsx|js|mjs|vue)$/.test(file.path)
      && (script.includes("</") || script.includes("/>"))) {
      const textSpans = jsxTextSpans(script).map((span) => ({
        ...span, kind: "jsx-text" as const,
      }));
      if (textSpans.length > 0) {
        spans = [...spans, ...textSpans]
          .sort((a, b) => a.start - b.start);
        masked = maskSpans(script, spans);
      }
    }
    primeMaskCache(script, masked);
    const { blocks, classes } = findBlocks(file, script, masked);
    const context: FileContext = {
      file, script, masked, spans,
      offsets: lineOffsetsOf(script),
      blocks, classes,
    };
    contexts.set(file.path, context);
    nodes.push(...context.blocks.map((block) => block.node));
  }

  // Imports and exports per file, built before resolution so
  // export-list aliases mark their blocks exported (entry points
  // and candidate picking depend on it).
  const importsByFile = new Map<string, Map<string, ImportInfo>>();
  const exportsByFile = new Map<string, ExportInfo>();
  for (const context of contexts.values()) {
    importsByFile.set(context.file.path, importMap(context, knownPaths));
    const info = exportInfoOf(context, knownPaths);
    exportsByFile.set(context.file.path, info);
    const localExported = new Set(info.local.values());
    for (const block of context.blocks) {
      if (block.node.kind === "method") continue;
      if (info.declared.has(block.node.name)
        || localExported.has(block.node.name)) {
        block.exported = true;
        block.node.exported = true;
      }
      if (info.defaultLocal === block.node.name
        || info.local.get("default") === block.node.name) {
        block.exported = true;
        block.node.exported = true;
        block.node.defaultExport = true;
      }
    }
  }

  // Routes first, so client HTTP calls can wire to them.
  interface RouteNode {
    node: GraphNode; method: string; path: string; order: number;
  }
  const routes: RouteNode[] = [];
  const routeIds = new Set<string>();
  const addRoute = (
    context: FileContext, method: string, rawPath: string, at: number,
    callOpen: number, skipFirstArg = true,
  ) => {
    const path = normalizeRoutePath(rawPath);
    const name = `${method} ${path}`;
    const line = lineAtOffset(context.offsets, at);
    const handlerChain = parseRouteHandlerChain(
      context.masked, callOpen, skipFirstArg);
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
  // Every registration, kept for handler wiring: direct
  // app.get(path, ...) and each link of a
  // router.route(path).all(mw).get(handler).post(handler)
  // chain, middleware and array handlers included.
  interface RouteRegistration {
    context: FileContext;
    method: string;
    rawPath: string;
    at: number;
    callOpen: number;
    skipFirstArg: boolean;
  }
  const routeRegistrations: RouteRegistration[] = [];
  const addRegistration = (registration: RouteRegistration) => {
    routeRegistrations.push(registration);
    addRoute(registration.context, registration.method,
      registration.rawPath, registration.at,
      registration.callOpen, registration.skipFirstArg);
  };
  for (const context of contexts.values()) {
    let routeMatch: RegExpExecArray | null;
    ROUTE_PATTERN.lastIndex = 0;
    while ((routeMatch = ROUTE_PATTERN.exec(context.script)) !== null) {
      if (insideSpans(context.spans, routeMatch.index)) continue;
      addRegistration({
        context,
        method: routeMatch[1].toUpperCase(),
        rawPath: routeMatch[2],
        at: routeMatch.index,
        callOpen: context.masked.indexOf("(", routeMatch.index),
        skipFirstArg: true,
      });
    }
    // Chain form: walk every .method(...) link after
    // .route(path), not just the first.
    const chainStart =
      /\b(?:app|router|server|fastify|hono|instance)\.route\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;
    while ((routeMatch = chainStart.exec(context.script)) !== null) {
      if (insideSpans(context.spans, routeMatch.index)) continue;
      const rawPath = routeMatch[1];
      let at = routeMatch.index + routeMatch[0].length;
      for (;;) {
        const link = context.masked.slice(at).match(
          /^\s*\.\s*(get|post|put|patch|delete|head|options|all)\s*\(/);
        if (!link) break;
        const callOpen = at + link[0].length - 1;
        addRegistration({
          context,
          method: link[1].toUpperCase(),
          rawPath,
          at: routeMatch.index,
          callOpen,
          skipFirstArg: false,
        });
        at = matchingBracketMasked(context.masked, callOpen) + 1;
      }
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

  // Constructor method node for a class owner in a file, so
  // new Svc() wires to the constructor instead of an unresolved
  // placeholder named after the class.
  const constructorNode = (
    file: string, ownerName: string, callLine?: number,
  ): GraphNode | undefined => pickCandidate(
    (nodesByFileAndName.get(`${file}\u0000constructor`) ?? [])
      .filter((node) => node.ownerName === ownerName), callLine);

  interface ResolvedExport {
    node?: GraphNode;
    // The export exists (class, object, enum, type, namespace)
    // even when no single node represents it, so callers do not
    // invent an unresolved placeholder for it.
    known: boolean;
    namespaceFile?: string; // export * as ns / namespace import
  }

  // Resolve a local binding name in a file: function/store/
  // component node, class constructor, or an imported binding
  // re-exported under an alias.
  const resolveLocalBinding = (
    file: string, localName: string, callLine: number | undefined,
    seen: Set<string>,
  ): ResolvedExport => {
    const direct = pickCandidate(
      (nodesByFileAndName.get(`${file}\u0000${localName}`) ?? [])
        .filter((node) => node.kind !== "method"), callLine);
    if (direct) return { node: direct, known: true };
    const cls = contexts.get(file)?.classes.find(
      (candidate) => candidate.bindingName === localName
        || candidate.name === localName);
    if (cls) {
      return {
        node: constructorNode(file, cls.ownerName, callLine),
        known: true,
      };
    }
    const imported = importsByFile.get(file)?.get(localName);
    if (imported) {
      if (imported.original === "*") {
        return { known: true, namespaceFile: imported.file };
      }
      return resolveExportedInfo(
        imported.file, imported.original, callLine, seen);
    }
    return { known: false };
  };

  // Node for an exported name in a file, following local aliases,
  // re-export chains, star barrels, and namespace re-exports.
  // Star barrels never re-export the default; cycles stop at the
  // seen set instead of recursing forever.
  const resolveExportedInfo = (
    file: string, original: string, callLine?: number,
    seen: Set<string> = new Set(),
  ): ResolvedExport => {
    const key = `${file}\u0000${original}`;
    if (seen.has(key)) return { known: false };
    seen.add(key);
    const info = exportsByFile.get(file);
    if (!info) return { known: false };
    if (original === "default") {
      const inFile = nodesByFile.get(file) ?? [];
      const defaultNode = inFile.find((node) => node.defaultExport)
        ?? inFile.find((node) => node.kind === "component");
      if (defaultNode) return { node: defaultNode, known: true };
      const defaultClass = contexts.get(file)?.classes.find(
        (candidate) => candidate.bindingName === "default");
      if (defaultClass) {
        return {
          node: constructorNode(file, defaultClass.ownerName, callLine),
          known: true,
        };
      }
      if (info.defaultLocal) {
        const resolved = resolveLocalBinding(
          file, info.defaultLocal, callLine, seen);
        return { ...resolved, known: true };
      }
      const reexport = info.reexport.get("default");
      if (reexport) {
        const resolved = resolveExportedInfo(
          reexport.file, reexport.original, callLine, seen);
        return { ...resolved, known: true };
      }
      if (info.hasDefault) return { known: true };
      // Legacy fallback for CommonJS-shaped files with no default
      // export statement the registry can see.
      const fallback = pickCandidate(
        inFile.filter((node) => node.exported && node.kind === "function"),
        callLine);
      return fallback ? { node: fallback, known: true } : { known: false };
    }
    const localName = info.local.get(original);
    if (localName !== undefined) {
      const resolved = resolveLocalBinding(file, localName, callLine, seen);
      return { ...resolved, known: true };
    }
    const reexport = info.reexport.get(original);
    if (reexport) {
      const resolved = resolveExportedInfo(
        reexport.file, reexport.original, callLine, seen);
      return { ...resolved, known: true };
    }
    const namespaceFile = info.starAs.get(original);
    if (namespaceFile) return { known: true, namespaceFile };
    if (info.declared.has(original)) {
      const resolved = resolveLocalBinding(file, original, callLine, seen);
      return { ...resolved, known: true };
    }
    let starKnown = false;
    for (const starFile of info.star) {
      const resolved = resolveExportedInfo(
        starFile, original, callLine, seen);
      if (resolved.node || resolved.namespaceFile) return resolved;
      if (resolved.known) starKnown = true;
    }
    if (starKnown) return { known: true };
    // Direct node the export registry did not see (CommonJS
    // assignment shapes): resolve heuristically as before.
    const direct = pickCandidate(
      (nodesByFileAndName.get(`${file}\u0000${original}`) ?? [])
        .filter((node) => node.kind !== "method"), callLine);
    return direct ? { node: direct, known: true } : { known: false };
  };

  const resolveExported = (
    file: string, original: string, callLine?: number,
  ): GraphNode | undefined =>
    resolveExportedInfo(file, original, callLine).node;

  // Structured probe mocks for each input's named type.
  // Declaration scanning reads script text (Vue template/style
  // blanked, lines preserved) so masked offsets slice correctly.
  const maskedByPath = new Map(
    [...contexts.values()].map((context) => [context.file.path, context.masked]));
  const scriptFiles = files.map((file) => ({
    path: file.path, text: scriptSourceOf(file),
  }));
  const declarations = collectTypeDeclarations(scriptFiles, maskedByPath);
  const tables = collectDrizzleTables(scriptFiles, maskedByPath);

  // Expand defineProps<Props>() / defineProps<Props & { extra }>()
  // into individual prop inputs, resolving the interface or type
  // alias in the component's file or where it imports it from.
  const expandPropsType = (
    typeText: string, context: FileContext, seen: Set<string>,
  ): BlockInput[] | undefined => {
    const text = typeText.trim();
    const union = splitTopLevel(text, "|").map((part) => part.trim());
    if (union.length > 1) {
      const picked = union.find(
        (part) => part !== "null" && part !== "undefined") ?? union[0];
      return expandPropsType(picked, context, seen);
    }
    const intersection = splitTopLevel(text, "&").map((part) => part.trim());
    if (intersection.length > 1) {
      const merged = new Map<string, BlockInput>();
      for (const part of intersection) {
        for (const input of expandPropsType(part, context, seen) ?? []) {
          merged.set(input.name, input);
        }
      }
      return merged.size > 0 ? [...merged.values()] : undefined;
    }
    if (text.startsWith("{")
      && matchingBracket(text, 0) === text.length - 1) {
      const inputs = splitTypeMembers(text.slice(1, -1))
        .map(typeMemberInput)
        .filter((input): input is BlockInput => input !== undefined);
      return inputs.length > 0 ? inputs : undefined;
    }
    const bare = text.match(
      /^([\p{L}_$][\p{L}\p{N}_$]*)(?:<([\s\S]*)>)?$/u);
    if (!bare) return undefined;
    const candidates = declarations.get(bare[1]) ?? [];
    const importedFile = importsByFile.get(context.file.path)
      ?.get(bare[1])?.file;
    const declaration = candidates.find(
      (candidate) => candidate.file === context.file.path)
      ?? candidates.find((candidate) => candidate.file === importedFile)
      ?? candidates[0];
    if (!declaration) return undefined;
    const key = `${declaration.file}\u0000${declaration.name}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    const typeArgs = bare[2]
      ? splitTopLevel(bare[2], ",").map((part) => part.trim()) : [];
    const substitution = new Map<string, string>();
    (declaration.typeParams ?? []).forEach((param, index) => {
      if (typeArgs[index]) substitution.set(param, typeArgs[index]);
    });
    const substitute = (value: string): string => {
      let result = value;
      for (const [param, arg] of substitution) {
        result = result.replace(new RegExp(`\\b${param}\\b`, "g"), arg);
      }
      return result;
    };
    if (declaration.aliasOf) {
      return expandPropsType(
        substitute(declaration.aliasOf), context, seen);
    }
    const merged = new Map<string, BlockInput>();
    for (const parentName of declaration.extendsNames ?? []) {
      for (const input of expandPropsType(parentName, context, seen) ?? []) {
        merged.set(input.name, input);
      }
    }
    for (const field of declaration.fields ?? []) {
      merged.set(field.name, {
        name: field.name,
        typeText: substitute(field.typeText),
        optional: field.optional || undefined,
      });
    }
    return merged.size > 0 ? [...merged.values()] : undefined;
  };
  for (const context of contexts.values()) {
    if (!context.file.path.endsWith(".vue")) continue;
    const component = context.blocks
      .find((block) => block.node.kind === "component");
    if (!component) continue;
    const typed = context.masked.match(/defineProps\s*</);
    if (!typed || typed.index === undefined) continue;
    const open = context.script.indexOf("<", typed.index);
    const close = matchingBracketMasked(context.masked, open);
    const inner = context.script.slice(open + 1, close).trim();
    if (inner.startsWith("{")
      && matchingBracket(inner, 0) === inner.length - 1) continue;
    const expanded = expandPropsType(inner, context, new Set());
    if (expanded && expanded.length > 0) {
      component.node.inputs = expanded;
    }
  }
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

    // A function declared inside a block is only visible to
    // calls inside that same brace scope: the block-scoped
    // const helper in one function must not steal helper()
    // calls in another function (or after the block) from the
    // imported helper. Top-level and method nodes stay visible.
    const blockByNodeId = new Map(
      context.blocks.map((block) => [block.node.id, block]));
    const braceRanges: Array<{ start: number; end: number }> = [];
    {
      const stack: number[] = [];
      for (let i = 0; i < masked.length; i++) {
        if (masked[i] === "{") stack.push(i);
        else if (masked[i] === "}") {
          const start = stack.pop();
          if (start !== undefined) {
            braceRanges.push({ start, end: i + 1 });
          }
        }
      }
    }
    const enclosingBraceByNodeId = new Map<
      string, { start: number; end: number } | undefined>();
    const candidateVisible = (
      candidate: GraphNode, callOffset: number | undefined,
    ): boolean => {
      if (callOffset === undefined || candidate.kind !== "function") {
        return true;
      }
      const candidateBlock = blockByNodeId.get(candidate.id);
      if (!candidateBlock) return true;
      if (!enclosingBraceByNodeId.has(candidate.id)) {
        let enclosing: { start: number; end: number } | undefined;
        for (const range of braceRanges) {
          if (range.start < candidateBlock.nameOffset
            && candidateBlock.nameOffset < range.end
            && (!enclosing
              || range.end - range.start
                < enclosing.end - enclosing.start)) {
            enclosing = range;
          }
        }
        enclosingBraceByNodeId.set(candidate.id, enclosing);
      }
      const enclosing = enclosingBraceByNodeId.get(candidate.id);
      if (!enclosing) return true; // top-level declaration
      return enclosing.start <= callOffset
        && callOffset < enclosing.end;
    };

    // Resolve a plain name called in this file: local node,
    // local class constructor (new Svc()), or imported export
    // through aliases and barrels.
    const resolveName = (
      name: string, callLine?: number, callOffset?: number,
    ): GraphNode | undefined => {
      const local = pickCandidate(
        (nodesByFileAndName.get(`${file.path}\u0000${name}`) ?? [])
          .filter((candidate) =>
            candidateVisible(candidate, callOffset)),
        callLine);
      if (local) return local;
      const cls = context.classes.find(
        (candidate) => candidate.bindingName === name
          || candidate.name === name);
      if (cls) {
        const ctor = constructorNode(file.path, cls.ownerName, callLine);
        if (ctor) return ctor;
      }
      const imported = imports.get(name);
      if (imported && imported.original !== "*") {
        return resolveExported(imported.file, imported.original, callLine);
      }
      return undefined;
    };

    // True when an imported name is a known export with no single
    // node (class without a constructor node, object, enum), so
    // no unresolved placeholder is invented for calling it.
    const knownImported = (name: string): boolean => {
      const imported = imports.get(name);
      if (!imported || imported.original === "*") return false;
      return resolveExportedInfo(imported.file, imported.original).known;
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
      /(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*(?::[^=]+)?=\s*new\s+([\p{L}_$][\p{L}\p{N}_$]*)(?:\s*\.\s*([\p{L}_$][\p{L}\p{N}_$]*))?\s*(?:<[^<>]*>)?\s*\(/gu)) {
      const classImport = imports.get(assignment[2]);
      classVars.set(assignment[1], {
        className: assignment[3] ?? assignment[2],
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
      if (rootImport && receiver === root) {
        // Namespace re-export: import { ns } from './index' where
        // the barrel does export * as ns from './a'; ns.helper().
        const info = resolveExportedInfo(
          rootImport.file, rootImport.original, callLine);
        if (info.namespaceFile) {
          const node = resolveExported(info.namespaceFile, method, callLine);
          return node ? { node, confidence: "resolved" } : undefined;
        }
      }
      if (storeVars.has(receiver)) {
        const node = inFile(storeVars.get(receiver) as string);
        return node ? { node, confidence: "resolved" } : undefined;
      }
      if (classVars.has(receiver)) {
        const { className, file: classFile } = classVars.get(receiver) as
          { className: string; file: string };
        const ownerNames = new Set<string>([
          className,
          imports.get(className)?.original ?? "",
          ...(contexts.get(classFile)?.classes ?? [])
            .filter((candidate) => candidate.bindingName === className
              || candidate.name === className
              || candidate.bindingName === imports.get(className)?.original)
            .map((candidate) => candidate.ownerName),
        ]);
        const candidates = (nodesByFileAndName.get(`${classFile}\u0000${method}`) ?? [])
          .filter((node) => node.ownerName !== undefined
            && ownerNames.has(node.ownerName));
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

      // Shadow scopes in this body: a name bound by a local
      // declaration, destructuring, catch clause, for-loop, or
      // inline arrow/function parameter is not the imported or
      // outer node of the same name inside that scope, so calls
      // and callback refs there must not wire to it. Outside
      // the scope the outer name wires again (block scope).
      interface ShadowScope {
        name: string;
        start: number;
        end: number;
        blocksPlain: boolean;
        blocksMember: boolean;
      }
      const shadows: ShadowScope[] = [];
      {
        // Brace ranges and bracket matching for the body.
        const braceRanges: Array<{ start: number; end: number }> = [];
        const matching = new Map<number, number>();
        const stack: Array<{ ch: string; at: number }> = [];
        for (let i = 0; i < body.length; i++) {
          const ch = body[i];
          if ("([{".includes(ch)) stack.push({ ch, at: i });
          else if (")]}".includes(ch)) {
            const popped = stack.pop();
            if (popped) {
              matching.set(popped.at, i);
              matching.set(i, popped.at);
              if (popped.ch === "{") {
                braceRanges.push({ start: popped.at, end: i + 1 });
              }
            }
          }
        }
        const enclosingBrace = (at: number) => {
          let best: { start: number; end: number } | undefined;
          for (const range of braceRanges) {
            if (range.start <= at && at < range.end
              && (!best || range.end - range.start
                < best.end - best.start)) {
              best = range;
            }
          }
          return best ?? { start: 0, end: body.length };
        };
        const addShadow = (
          names: string[], start: number, end: number,
          blocksPlain = true, blocksMember = true,
        ) => {
          for (const name of names) {
            shadows.push({ name, start, end, blocksPlain, blocksMember });
          }
        };
        // const/let/var declarators, destructured included.
        const declPattern = /\b(const|let|var)\s+/g;
        let declMatch: RegExpExecArray | null;
        while ((declMatch = declPattern.exec(body)) !== null) {
          const kind = declMatch[1];
          let at = declMatch.index + declMatch[0].length;
          // for (const x of ...) scopes to the loop, not the
          // enclosing block.
          let scope = kind === "var"
            ? { start: 0, end: body.length }
            : enclosingBrace(declMatch.index);
          const beforeDecl = body.slice(
            Math.max(0, declMatch.index - 16), declMatch.index);
          if (/\bfor\s*\(\s*$/.test(beforeDecl)) {
            const openParen = body.lastIndexOf("(", declMatch.index);
            const closeParen = matching.get(openParen) ?? -1;
            if (closeParen > 0) {
              const after = skipSpace(body, closeParen + 1);
              scope = body[after] === "{"
                ? { start: declMatch.index,
                    end: (matching.get(after) ?? body.length) + 1 }
                : { start: declMatch.index, end: closeParen + 1 };
            }
          }
          for (;;) {
            at = skipSpace(body, at);
            const patternStart = at;
            let patternEnd: number;
            let destructured = false;
            if (body[at] === "{" || body[at] === "[") {
              destructured = true;
              patternEnd = (matching.get(at) ?? at) + 1;
            } else {
              const ident = body.slice(at)
                .match(/^[\p{L}_$][\p{L}\p{N}_$]*/u);
              if (!ident) break;
              patternEnd = at + ident[0].length;
            }
            const names = bindingNamesOf(
              body.slice(patternStart, patternEnd));
            // Skip a type annotation to the initializer.
            let cursor = skipSpace(body, patternEnd);
            if (body[cursor] === ":") {
              cursor = skipSpace(
                body, consumeType(body, cursor + 1));
            }
            let initializer = "";
            let declaratorEnd = cursor;
            if (body[cursor] === "=" && body[cursor + 1] !== ">"
              && body[cursor + 1] !== "=") {
              const initStart = skipSpace(body, cursor + 1);
              let depth = 0;
              let i = initStart;
              while (i < body.length) {
                const ch = body[i];
                if ("([{".includes(ch)) depth++;
                else if (")]}".includes(ch)) {
                  if (depth === 0) break;
                  depth--;
                } else if (depth === 0 && (ch === "," || ch === ";")) {
                  break;
                }
                i++;
              }
              initializer = body.slice(initStart, i).trim();
              declaratorEnd = i;
            }
            if (destructured) {
              addShadow(names, scope.start, scope.end);
            } else if (names.length === 1) {
              const name = names[0];
              const callableInit =
                /^(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[\p{L}_$][\p{L}\p{N}_$]*\s*=>|(?:React\s*\.\s*)?(?:memo|forwardRef)\s*(?:<[^>]*>)?\s*\(|class\b)/u
                  .test(initializer);
              const localNode = callableInit && pickCandidate(
                nodesByFileAndName.get(`${file.path}\u0000${name}`),
                lineOf(declMatch.index));
              if (!localNode) {
                // Object literal / new / store receivers still
                // resolve member calls; plain calls to them do
                // not wire to an outer function of the name.
                const receiverInit =
                  /^(\{|new\s|use[A-Z][\w$]*Store\s*\()/.test(
                    initializer);
                addShadow([name], scope.start, scope.end,
                  true, !receiverInit);
              }
            }
            if (body[declaratorEnd] === ",") {
              at = declaratorEnd + 1;
              continue;
            }
            break;
          }
        }
        // catch (error) / catch ({ helper }) scopes to its block.
        const catchPattern = /\bcatch\s*\(/g;
        let catchMatch: RegExpExecArray | null;
        while ((catchMatch = catchPattern.exec(body)) !== null) {
          const openParen = catchMatch.index
            + catchMatch[0].length - 1;
          const closeParen = matching.get(openParen);
          if (closeParen === undefined) continue;
          const names = bindingNamesOf(
            body.slice(openParen + 1, closeParen));
          const after = skipSpace(body, closeParen + 1);
          const end = body[after] === "{"
            ? (matching.get(after) ?? body.length) + 1
            : closeParen + 1;
          addShadow(names, catchMatch.index, end);
        }
        // Inline arrow parameters: (helper) => helper(),
        // helper => helper(). Indexed arrows are blanked out
        // of the parent body; inline callbacks are not.
        let arrowAt = body.indexOf("=>");
        while (arrowAt !== -1) {
          let paramNames: string[] = [];
          let paramStart = arrowAt;
          let prev = arrowAt - 1;
          while (prev >= 0 && /\s/.test(body[prev])) prev--;
          if (body[prev] === ")") {
            const openParen = matching.get(prev);
            if (openParen !== undefined) {
              paramStart = openParen;
              paramNames = [...paramNamesOf(
                body.slice(openParen + 1, prev))];
              // Destructured params bind only the target names.
              const paramText = body.slice(openParen + 1, prev);
              if (paramText.includes("{") || paramText.includes("[")) {
                paramNames = splitTopLevel(paramText, ",")
                  .flatMap((part) => bindingNamesOf(
                    splitTopLevel(part, ":")[0]));
              }
            }
          } else {
            const ident = body.slice(Math.max(0, prev - 64), prev + 1)
              .match(/([\p{L}_$][\p{L}\p{N}_$]*)$/u);
            if (ident) {
              paramNames = [ident[1]];
              paramStart = prev + 1 - ident[1].length;
            }
          }
          const bodyAt = skipSpace(body, arrowAt + 2);
          let end: number;
          if (body[bodyAt] === "{") {
            end = (matching.get(bodyAt) ?? body.length) + 1;
          } else {
            let depth = 0;
            let i = bodyAt;
            while (i < body.length) {
              const ch = body[i];
              if ("([{".includes(ch)) depth++;
              else if (")]}".includes(ch)) {
                if (depth === 0) break;
                depth--;
              } else if (depth === 0 && (ch === "," || ch === ";")) {
                break;
              }
              i++;
            }
            end = i;
          }
          addShadow(paramNames, paramStart, end);
          arrowAt = body.indexOf("=>", arrowAt + 2);
        }
        // Inline function expressions: function (helper) { ... }
        const fnPattern =
          /\bfunction\s*\*?\s*(?:[\p{L}_$][\p{L}\p{N}_$]*)?\s*\(/gu;
        let fnMatch: RegExpExecArray | null;
        while ((fnMatch = fnPattern.exec(body)) !== null) {
          const openParen = fnMatch.index + fnMatch[0].length - 1;
          const closeParen = matching.get(openParen);
          if (closeParen === undefined) continue;
          const after = skipSpace(body, closeParen + 1);
          if (body[after] !== "{") continue;
          addShadow(
            [...paramNamesOf(body.slice(openParen + 1, closeParen))],
            fnMatch.index, (matching.get(after) ?? body.length) + 1);
        }
      }
      const shadowed = (
        name: string, at: number, member: boolean,
      ): boolean => shadows.some((shadow) =>
        shadow.name === name && shadow.start <= at && at < shadow.end
        && (member ? shadow.blocksMember : shadow.blocksPlain));

      // Member calls first: a.b.c(), ns.helper(), this.save(),
      // and optional chains api?.save(), api.save?.().
      const memberPattern =
        /(?<![\p{L}\p{N}_$])(?<!(?<!\.\.)\.)([\p{L}_$][\p{L}\p{N}_$]*|this)((?:\s*(?:\?\.|\.)\s*[\p{L}_$][\p{L}\p{N}_$]*)+)/gu;
      let memberMatch: RegExpExecArray | null;
      while ((memberMatch = memberPattern.exec(body)) !== null) {
        const parts = [memberMatch[1],
          ...[...memberMatch[2].matchAll(/[\p{L}_$][\p{L}\p{N}_$]*/gu)]
            .map((part) => part[0])];
        const method = parts[parts.length - 1];
        const receiver = parts[parts.length - 2];
        let after = skipSpace(body, memberMatch.index + memberMatch[0].length);
        if (body.startsWith("?.", after)) {
          after = skipSpace(body, after + 2);
        }
        if (!isCallAt(body, after)) continue;
        if (NOT_CALLS.has(method)) continue;
        if (parts[0] !== "this"
          && shadowed(parts[0], memberMatch.index, true)) continue;
        const resolved = resolveMember(
          parts[0], receiver, method, block, lineOf(memberMatch.index));
        if (resolved && resolved.node.id !== block.node.id) {
          calledIds.add(resolved.node.id);
          addWire(block.node.id, resolved.node.id, resolved.confidence);
        }
      }

      // Plain calls: helper(), helper<T>(), helper?.(), await helper()
      const callPattern = /(?<![\p{L}\p{N}_$])([\p{L}_$][\p{L}\p{N}_$]*)(?=\s*(?:\?\.)?\s*(?:\(|<))/gu;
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
        let after = skipSpace(body, callMatch.index + calleeName.length);
        if (body.startsWith("?.", after)) {
          after = skipSpace(body, after + 2);
        }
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
        if (shadowed(calleeName, callMatch.index, false)) continue;
        const callLine = lineOf(callMatch.index);
        const target = resolveName(
          calleeName, callLine, block.bodyOffset + callMatch.index);
        if (target) {
          if (target.id === block.node.id) continue;
          calledIds.add(target.id);
          addWire(block.node.id, target.id, "resolved");
        } else if (imports.has(calleeName)
          && imports.get(calleeName)?.original !== "*"
          && !knownImported(calleeName)) {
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

      // Callback references: items.map(helper),
      // setInterval(tick, 50), el.addEventListener('click',
      // onClick), emitter.on('save', api.save),
      // promise.then(api.load, onError), setTimeout(this.tick).
      const callbackContainers = new Set([
        "map", "filter", "forEach", "find", "findIndex", "some",
        "every", "reduce", "reduceRight", "sort", "then", "catch",
        "finally", "on", "once", "addListener", "addEventListener",
        "removeEventListener", "subscribe", "setTimeout",
        "setInterval", "requestAnimationFrame", "queueMicrotask",
      ]);
      const eventContainers = new Set([
        "on", "once", "addListener", "addEventListener",
        "removeEventListener",
      ]);
      const containerPattern =
        /(?:\.\s*|\b)(map|filter|forEach|find|findIndex|some|every|reduce|reduceRight|sort|then|catch|finally|on|once|addListener|addEventListener|removeEventListener|subscribe|setTimeout|setInterval|requestAnimationFrame|queueMicrotask)\s*\(/g;
      let containerMatch: RegExpExecArray | null;
      while ((containerMatch = containerPattern.exec(body)) !== null) {
        const container = containerMatch[1];
        if (!callbackContainers.has(container)) continue;
        const openParen = containerMatch.index
          + containerMatch[0].length - 1;
        const closeParen = matchingBracketMasked(body, openParen);
        if (closeParen <= openParen) continue;
        const args = splitTopLevel(
          body.slice(openParen + 1, closeParen), ",");
        const callbackArgs = eventContainers.has(container)
          ? args.slice(1)
          : container === "then" ? args.slice(0, 2)
          : args.slice(0, 1);
        for (const rawArg of callbackArgs) {
          let arg = rawArg.trim()
            .replace(/\?\./g, ".");
          const bindMatch = arg.match(
            /^([\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)*|this(?:\.[\p{L}_$][\p{L}\p{N}_$]*)+)\.bind\s*\([\s\S]*\)$/u);
          if (bindMatch) arg = bindMatch[1];
          const ref = arg.match(
            /^(this|[\p{L}_$][\p{L}\p{N}_$]*)((?:\.[\p{L}_$][\p{L}\p{N}_$]*)*)$/u);
          if (!ref) continue;
          const parts = [ref[1],
            ...ref[2].split(".").filter(Boolean)];
          const at = containerMatch.index;
          if (parts.length === 1) {
            const name = parts[0];
            if (NOT_CALLS.has(name) || block.paramNames.has(name)
              || shadowed(name, at, false)) continue;
            const target = resolveName(
              name, lineOf(at), block.bodyOffset + at);
            if (target && target.id !== block.node.id) {
              calledIds.add(target.id);
              addWire(block.node.id, target.id, "resolved");
            }
          } else {
            if (parts[0] !== "this"
              && (block.paramNames.has(parts[0])
                || shadowed(parts[0], at, true))) continue;
            const resolved = resolveMember(
              parts[0], parts[parts.length - 2],
              parts[parts.length - 1], block, lineOf(at));
            if (resolved && resolved.node.id !== block.node.id) {
              calledIds.add(resolved.node.id);
              addWire(block.node.id, resolved.node.id,
                resolved.confidence);
            }
          }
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
        if (!jsxMatch[2]
          && (block.paramNames.has(componentName)
            || shadowed(componentName, jsxMatch.index, false))) {
          continue;
        }
        let target: GraphNode | undefined;
        if (jsxMatch[2]) {
          const rootImport = imports.get(jsxMatch[1]);
          if (rootImport?.original === "*") {
            target = resolveExported(rootImport.file, componentName);
          }
        } else {
          target = resolveName(
            componentName, lineOf(jsxMatch.index),
            block.bodyOffset + jsxMatch.index)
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
    for (const registration of routeRegistrations) {
      if (registration.context !== context) continue;
      const name = `${registration.method} ` +
        normalizeRoutePath(registration.rawPath);
      const routeNode = routeNodeByFileAndName.get(
        `${file.path}\u0000${name}`);
      if (!routeNode) continue;
      const chain = parseRouteHandlerChain(
        masked, registration.callOpen, registration.skipFirstArg);
      for (const entry of chain) {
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
          } else {
            handler = pickCandidate(
              (nodesByFileAndName.get(`${file.path}\u0000${member}`) ?? [])
                .filter((node) => node.ownerName === root));
          }
        } else {
          handler = resolveName(
            handlerName, lineAtOffset(offsets, registration.at));
        }
        if (handler
          && (handler.kind === "function" || handler.kind === "method")) {
          calledIds.add(handler.id);
          addWire(routeNode.id, handler.id, "resolved");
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
    // Segment-pattern match between a route path and a call
    // path: a route :param (or *) segment matches one literal
    // call segment, literal segments must be equal, and an
    // exact literal route outscores a param route for the same
    // call. Alignments: full, route-as-suffix (baseURL split),
    // call-as-suffix. Method: exact beats app.all.
    const segmentsOf = (path: string): string[] =>
      path.split("/").filter(Boolean);
    const isParamSegment = (segment: string): boolean =>
      segment.startsWith(":") || segment === "*";
    const alignmentScore = (
      route: RouteNode, callPath: string,
      callMethod: string | undefined,
    ): number | undefined => {
      if (callMethod && route.method !== callMethod
        && route.method !== "ALL") return undefined;
      const routeSegs = segmentsOf(route.path);
      const callSegs = segmentsOf(callPath);
      const scoreAt = (
        routeAt: number, callAt: number, count: number,
      ): number | undefined => {
        let score = 0;
        for (let i = 0; i < count; i++) {
          const routeSeg = routeSegs[routeAt + i];
          const callSeg = callSegs[callAt + i];
          if (routeSeg === "*") {
            score += 1;
          } else if (isParamSegment(routeSeg)) {
            score += isParamSegment(callSeg) ? 3 : 2;
          } else if (routeSeg === callSeg) {
            score += 4;
          } else {
            return undefined;
          }
        }
        return score;
      };
      let best: number | undefined;
      const consider = (score: number | undefined, bonus: number) => {
        if (score === undefined) return;
        const total = bonus + score * 10
          + (callMethod && route.method === callMethod ? 2 : 0);
        if (best === undefined || total > best) best = total;
      };
      if (routeSegs.length === callSegs.length) {
        consider(scoreAt(0, 0, routeSegs.length), 100);
      }
      // Trailing wildcard swallows the rest of the call path.
      if (routeSegs[routeSegs.length - 1] === "*"
        && callSegs.length >= routeSegs.length - 1) {
        consider(scoreAt(0, 0, routeSegs.length - 1), 90);
      }
      if (routeSegs.length < callSegs.length) {
        consider(scoreAt(0, callSegs.length - routeSegs.length,
          routeSegs.length), 40);
      }
      if (callSegs.length < routeSegs.length) {
        consider(scoreAt(routeSegs.length - callSegs.length, 0,
          callSegs.length), 40);
      }
      return best;
    };
    const paramRoutes = routes.filter((route) =>
      segmentsOf(route.path).some(isParamSegment));
    for (const call of httpCalls) {
      const line = lineAtOffset(offsets, call.index);
      const owner = enclosingBlock(context, line);
      if (!owner) continue;
      if (!owner.node.sideEffects.includes("network")) {
        owner.node.sideEffects.push("network");
      }
      interface RouteCandidate {
        route: RouteNode;
        score: number;
        exact: boolean;
      }
      const candidates: RouteCandidate[] = [];
      const addCandidate = (
        route: RouteNode | undefined, exact: boolean,
      ) => {
        if (!route) return;
        const score = alignmentScore(route, call.path, call.method);
        if (score === undefined) return;
        const existing = candidates.find(
          (candidate) => candidate.route === route);
        if (existing) {
          existing.score = Math.max(existing.score, score);
          existing.exact = existing.exact || exact;
        } else {
          candidates.push({ route, score, exact });
        }
      };
      // Literal exact and suffix routes through the maps;
      // param routes by pattern scan (fetch('/users/123')
      // against GET /users/:id, app.all included).
      addCandidate(pickRoute(routesByPath, call.path, call.method),
        true);
      addCandidate(pickRoute(routesByKey, routeKey(call.path),
        call.method), false);
      addCandidate(pickRoute(routesByPathSuffix, call.path,
        call.method), false);
      addCandidate(pickRoute(routesByKeySuffix, routeKey(call.path),
        call.method), false);
      for (const part of suffixesOf(call.path)) {
        addCandidate(pickRoute(routesByPath, part, call.method),
          false);
      }
      for (const part of suffixesOf(routeKey(call.path))) {
        addCandidate(pickRoute(routesByKey, part, call.method),
          false);
      }
      for (const route of paramRoutes) addCandidate(route, false);
      candidates.sort((a, b) =>
        b.score - a.score || a.route.order - b.route.order);
      const picked = candidates[0];
      if (!picked) continue;
      calledIds.add(picked.route.node.id);
      addWire(owner.node.id, picked.route.node.id,
        picked.exact ? "resolved" : "guessed");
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
        // Line offsets once for every handler, not once per
        // handler (quadratic on handler-heavy templates).
        const fileOffsets = lineOffsetsOf(file.text);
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
            fileOffsets, template.startOffset + handlerMatch.index);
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
