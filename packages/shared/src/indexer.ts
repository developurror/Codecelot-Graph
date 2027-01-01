// Index JS/TS source files into graph nodes and wires.
// Heuristic parser: honest confidence labels say what was resolved or guessed.

import type { BlockInput, GraphIndex, GraphNode, GraphWire } from "./types.js";
import {
  collectDrizzleTables, collectTypeDeclarations, matchingBracket,
  mockTemplateForType, splitTopLevel,
} from "./mock.ts";

export interface SourceFile {
  path: string; // workspace-relative
  text: string;
}

// Prefix patterns only; the parameter list is read with bracket
// matching so object types and function types inside it survive.
const FUNCTION_PATTERNS = [
  // export async function name( / function name(
  /(?:^|\n)\s*(export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/g,
  // export const name = async ( / const name = (
  /(?:^|\n)\s*(export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?\(/g,
];

const ROUTE_PATTERN = /\b(?:app|router|server)\.(get|post|put|patch|delete)\s*\(\s*['"`]([^'"`]+)['"`]/g;
const CALL_PATTERN = /\b([A-Za-z_$][\w$]*)\s*\(/g;
const IMPORT_PATTERN = /import\s+(?:type\s+)?(?:\{([^}]+)\}|([A-Za-z_$][\w$]*)(?:\s*,\s*\{([^}]+)\})?)\s+from\s+['"`]([^'"`]+)['"`]/g;
const JSX_HANDLER_PATTERN = /on[A-Z][A-Za-z]*=\{\s*(?:\([^)]*\)\s*=>\s*)?([A-Za-z_$][\w$]*)\s*(?:\(|\})/g;
// Pinia store: export const useAuthStore = defineStore('auth', ...)
const STORE_PATTERN = /(?:^|\n)\s*(export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*defineStore\s*\(/g;
// Vue template event: @click="save", @submit.prevent="savePost(item)"
const VUE_HANDLER_PATTERN = /(?:@|v-on:)[A-Za-z][\w-]*(?:\.[A-Za-z]+)*\s*=\s*"\s*(?:\([^)]*\)\s*=>\s*)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*(?:\(|"|$)/g;
// Client HTTP call with a literal path: api.get('/posts'), axios.post(`...`)
const HTTP_CALL_PATTERN = /\b(?:axios|api|client|http|request)\.(get|post|put|patch|delete)\s*\(\s*['"`]([^'"`]+)['"`]/g;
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
export function scriptSourceOf(file: SourceFile): string {
  if (!file.path.endsWith(".vue")) return file.text;
  const lines = file.text.split("\n").map(() => "");
  for (const block of vueScriptBlocks(file.text)) {
    const startLine = file.text.slice(0, block.startOffset).split("\n").length - 1;
    block.content.split("\n").forEach((line, index) => {
      if (startLine + index < lines.length) lines[startLine + index] = line;
    });
  }
  return lines.join("\n");
}

// Component name from a .vue filename: PostCard.vue -> PostCard.
function componentNameOf(path: string): string {
  const base = path.split("/").pop() ?? path;
  return base.replace(/\.vue$/, "");
}

const NOT_CALLS = new Set([
  "if", "for", "while", "switch", "catch", "return", "typeof", "new",
  "function", "await", "yield", "delete", "void", "in", "of",
]);

const SIDE_EFFECT_HINTS: Array<[RegExp, string]> = [
  [/\b(fetch|axios|http\.request|https\.request)\s*\(/, "network"],
  [/\b(writeFile|readFile|createWriteStream|fs\.)/, "file"],
  [/\b(localStorage|sessionStorage)\b/, "storage"],
  [/\b(document\.|window\.)/, "dom"],
];

// Count lines up to a character offset. Lines are 1-based.
function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

// Find the closing brace matching the opening brace at openIndex.
function closingBrace(text: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    if (text[i] === "{") depth++;
    if (text[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length - 1;
}

// Parse a parameter list into name and type text pairs.
// Splits respect brackets, so Record<string, number> stays one type.
export function parseInputs(paramText: string): BlockInput[] {
  if (!paramText.trim()) return [];
  return splitTopLevel(paramText, ",")
    .filter((part) => part.trim())
    .map((part) => {
      const colonParts = splitTopLevel(part, ":");
      const rawName = (colonParts[0] ?? "").trim()
        .replace(/^\.\.\./, "")
        .replace(/^(?:private|public|protected|readonly)\s+/, "");
      const name = rawName.startsWith("{") || rawName.startsWith("[")
        ? "input"
        : rawName.split("=")[0].trim().replace(/\?$/, "");
      let typeText = colonParts.slice(1).join(":").trim();
      // Drop a default value: post: DbPost = fallback. A lone "=" at
      // depth zero, not the "=>" of a function type.
      let depth = 0;
      for (let i = 0; i < typeText.length; i++) {
        const ch = typeText[i];
        if ("([{<".includes(ch)) depth++;
        else if (")]}>".includes(ch)) depth = Math.max(0, depth - 1);
        else if (ch === "=" && depth === 0 && typeText[i + 1] !== ">") {
          typeText = typeText.slice(0, i).trim();
          break;
        }
      }
      return { name: name || "input", typeText: typeText || "unknown" };
    })
    .filter((input) => input.name.length > 0);
}

interface FoundBlock {
  node: GraphNode;
  bodyText: string;
  exported: boolean;
}

// Props of a Vue component from defineProps, typed or runtime form.
// Typed: defineProps<{ title: string; count?: number }>()
// Runtime: defineProps({ title: String, count: { type: Number } })
function vueProps(scriptText: string): BlockInput[] {
  const typed = scriptText.match(/defineProps\s*</);
  if (typed && typed.index !== undefined) {
    const open = scriptText.indexOf("<", typed.index);
    const close = matchingBracket(scriptText, open);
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
        .filter((input) => /^[A-Za-z_$][\w$]*$/.test(input.name));
    }
    // defineProps<SomeProps>() — one structured input named props.
    return [{ name: "props", typeText: inner }];
  }
  const runtime = scriptText.match(/defineProps\s*\(\s*\{/);
  if (runtime && runtime.index !== undefined) {
    const open = scriptText.indexOf("{", runtime.index);
    const close = matchingBracket(scriptText, open);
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
      .filter((input) => /^[A-Za-z_$][\w$]*$/.test(input.name));
  }
  return [];
}

// Event names from defineEmits, typed or runtime form.
function vueEmits(scriptText: string): string[] {
  const typed = scriptText.match(/defineEmits\s*</);
  if (typed && typed.index !== undefined) {
    const open = scriptText.indexOf("<", typed.index);
    const close = matchingBracket(scriptText, open);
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

// Find function blocks in one file. scriptText is the file text with
// Vue template/style blanked out, line numbers preserved.
function findBlocks(file: SourceFile, scriptText: string): FoundBlock[] {
  const blocks: FoundBlock[] = [];
  for (const pattern of FUNCTION_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(scriptText)) !== null) {
      const exported = Boolean(match[1]);
      const name = match[2];
      const openParen = match.index + match[0].length - 1;
      const closeParen = matchingBracket(scriptText, openParen);
      const paramText = scriptText.slice(openParen + 1, closeParen);
      const openBrace = scriptText.indexOf("{", closeParen);
      const closeBrace = closingBrace(scriptText, openBrace);
      const bodyText = scriptText.slice(openBrace, closeBrace + 1);
      const sideEffects = SIDE_EFFECT_HINTS
        .filter(([hint]) => hint.test(bodyText))
        .map(([, label]) => label);
      blocks.push({
        exported,
        bodyText,
        node: {
          id: `${file.path}#${name}`,
          name,
          kind: "function",
          range: {
            file: file.path,
            startLine: lineAt(scriptText,
              match.index + match[0].search(/\S/)),
            endLine: lineAt(scriptText, closeBrace),
          },
          entryPoint: false,
          inputs: parseInputs(paramText),
          sideEffects,
          confidence: "resolved",
        },
      });
    }
  }
  // Pinia stores: the node name is the useXStore binding, so plain
  // call resolution wires useAuthStore() callers to it.
  STORE_PATTERN.lastIndex = 0;
  let storeMatch: RegExpExecArray | null;
  while ((storeMatch = STORE_PATTERN.exec(scriptText)) !== null) {
    const openParen = storeMatch.index + storeMatch[0].length - 1;
    const closeParen = matchingBracket(scriptText, openParen);
    blocks.push({
      exported: Boolean(storeMatch[1]),
      bodyText: scriptText.slice(openParen, closeParen + 1),
      node: {
        id: `${file.path}#${storeMatch[2]}`,
        name: storeMatch[2],
        kind: "store",
        range: {
          file: file.path,
          startLine: lineAt(scriptText, storeMatch.index),
          endLine: lineAt(scriptText, closeParen),
        },
        entryPoint: false,
        inputs: [],
        sideEffects: [],
        confidence: "resolved",
      },
    });
  }

  // Vue component node: named from the filename, props as inputs.
  // Views and App are entry points (the router / mount reaches them).
  if (file.path.endsWith(".vue")) {
    const name = componentNameOf(file.path);
    const scriptBlock = vueScriptBlocks(file.text)[0];
    const isView = /(^|\/)views\//.test(file.path) || name === "App";
    blocks.push({
      exported: true,
      bodyText: "",
      node: {
        id: `${file.path}#${name}`,
        name,
        kind: "component",
        range: {
          file: file.path,
          startLine: scriptBlock ? lineAt(file.text, scriptBlock.startOffset) : 1,
          endLine: file.text.split("\n").length,
        },
        entryPoint: isView,
        inputs: vueProps(scriptText),
        sideEffects: [],
        emits: vueEmits(scriptText),
        confidence: "resolved",
      },
    });
  }
  return blocks;
}

// Map imported names to the file they come from, when the path is relative.
function importMap(
  file: SourceFile, scriptText: string, knownPaths: Set<string>,
): Map<string, string> {
  const map = new Map<string, string>();
  IMPORT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = IMPORT_PATTERN.exec(scriptText)) !== null) {
    const source = match[4];
    let target: string | undefined;
    if (source.startsWith("@/")) {
      // Vite alias for the client src folder; match by path suffix.
      const rest = source.slice(2);
      target = [...knownPaths].find((candidate) =>
        [rest, `${rest}.ts`, `${rest}.tsx`, `${rest}.js`, `${rest}.vue`,
          `${rest}/index.ts`]
          .some((suffix) => candidate === suffix || candidate.endsWith(`/${suffix}`)));
    } else if (source.startsWith(".")) {
      const dir = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "";
      const base = normalizePath(`${dir}/${source}`);
      target = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.jsx`,
        `${base}.vue`, base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx"),
        `${base}/index.ts`, `${base}/index.vue`]
        .find((candidate) => knownPaths.has(candidate));
    }
    if (!target) continue;
    const namedList = match[1] ?? match[3];
    const names = [
      ...(match[2] ? [match[2]] : []),
      ...(namedList
        ? namedList.split(",").map((part) =>
            part.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop() ?? "")
        : []),
    ];
    for (const name of names) if (name) map.set(name, target);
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
  if (!path.startsWith("/")) path = `/${path}`;
  if (path.length > 1) path = path.replace(/\/+$/, "");
  return path;
}

// True when one path is the other with an extra prefix segment,
// e.g. client /api/posts against route /posts (baseURL split).
function pathSuffixMatch(a: string, b: string): boolean {
  // Both paths start with "/", so a suffix match is segment-aligned:
  // /api/posts ends with /posts, the /api prefix is whole segments.
  return (a.length > b.length && a.endsWith(b))
    || (b.length > a.length && b.endsWith(a));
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
export function indexFiles(files: SourceFile[]): GraphIndex {
  const started = Date.now();
  const knownPaths = new Set(files.map((file) => file.path));
  const scriptByFile = new Map(files.map((file) => [file.path, scriptSourceOf(file)]));
  const blocksByFile = new Map<string, FoundBlock[]>();
  const nodes: GraphNode[] = [];
  const wires: GraphWire[] = [];
  const wireKeys = new Set<string>();
  const addWire = (fromId: string, toId: string, confidence: GraphWire["confidence"]) => {
    const key = `${fromId}->${toId}`;
    if (fromId === toId || wireKeys.has(key)) return;
    wireKeys.add(key);
    wires.push({ fromId, toId, confidence });
  };

  for (const file of files) {
    const blocks = findBlocks(file, scriptByFile.get(file.path) ?? file.text);
    blocksByFile.set(file.path, blocks);
    nodes.push(...blocks.map((block) => block.node));
  }

  // Routes first, so client HTTP calls can wire to them.
  interface RouteNode { node: GraphNode; method: string; path: string }
  const routes: RouteNode[] = [];
  for (const file of files) {
    const scriptText = scriptByFile.get(file.path) ?? file.text;
    ROUTE_PATTERN.lastIndex = 0;
    let routeMatch: RegExpExecArray | null;
    while ((routeMatch = ROUTE_PATTERN.exec(scriptText)) !== null) {
      const method = routeMatch[1].toUpperCase();
      const path = normalizeRoutePath(routeMatch[2]);
      const name = `${method} ${path}`;
      const line = lineAt(scriptText, routeMatch.index);
      const node: GraphNode = {
        id: `${file.path}#route:${name}`, name, kind: "route",
        range: { file: file.path, startLine: line, endLine: line },
        entryPoint: true, inputs: [], sideEffects: ["network"], confidence: "resolved",
      };
      if (!nodes.some((candidate) => candidate.id === node.id)) nodes.push(node);
      routes.push({ node, method, path });
    }
  }

  // Structured probe mocks: resolve each input's named type against
  // interface/type declarations, preferring the node's own file and
  // the file the type was imported from.
  const declarations = collectTypeDeclarations(files);
  const tables = collectDrizzleTables(files);
  for (const file of files) {
    const imports = importMap(file, scriptByFile.get(file.path) ?? file.text, knownPaths);
    for (const block of blocksByFile.get(file.path) ?? []) {
      for (const input of block.node.inputs) {
        const bareName = input.typeText.trim().match(/^([A-Za-z_$][\w$]*)/)?.[1];
        const preferred = [file.path];
        if (bareName && imports.has(bareName)) {
          preferred.push(imports.get(bareName) as string);
        }
        const { template, note } = mockTemplateForType(
          input.typeText, declarations, preferred, tables);
        if (template !== undefined) input.mockTemplate = template;
        if (note !== undefined) input.mockNote = note;
      }
    }
  }

  const nodeByFileAndName = new Map(nodes.map((node) => [node.id, node]));
  const calledIds = new Set<string>();
  const externalTargetIds = new Set<string>();

  // Smallest block in a file whose range contains a line: the
  // function a fetch/store call belongs to, else the component.
  const enclosingBlock = (file: SourceFile, line: number): FoundBlock | undefined =>
    (blocksByFile.get(file.path) ?? [])
      .filter((block) =>
        line >= block.node.range.startLine && line <= block.node.range.endLine)
      .sort((a, b) =>
        (a.node.range.endLine - a.node.range.startLine)
        - (b.node.range.endLine - b.node.range.startLine))[0];

  // External "User action" node for a template/JSX handler line.
  const externalNode = (file: SourceFile, line: number): GraphNode => {
    const externalId = `${file.path}#external:${line}`;
    let external = nodeByFileAndName.get(externalId);
    if (!external) {
      external = {
        id: externalId, name: "User action", kind: "external",
        range: { file: file.path, startLine: line, endLine: line },
        entryPoint: true, inputs: [], sideEffects: [], confidence: "guessed",
      };
      nodes.push(external);
      nodeByFileAndName.set(externalId, external);
    }
    return external;
  };

  for (const file of files) {
    const scriptText = scriptByFile.get(file.path) ?? file.text;
    const imports = importMap(file, scriptText, knownPaths);
    const resolveName = (name: string): GraphNode | undefined => {
      const local = nodeByFileAndName.get(`${file.path}#${name}`);
      if (local) return local;
      const importedFile = imports.get(name);
      return importedFile
        ? nodeByFileAndName.get(`${importedFile}#${name}`)
        : undefined;
    };

    // Plain calls inside each block body.
    for (const block of blocksByFile.get(file.path) ?? []) {
      CALL_PATTERN.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = CALL_PATTERN.exec(block.bodyText)) !== null) {
        const calleeName = match[1];
        if (calleeName === block.node.name || NOT_CALLS.has(calleeName)) continue;
        const target = resolveName(calleeName);
        if (target) {
          calledIds.add(target.id);
          addWire(block.node.id, target.id, "resolved");
        } else if (imports.has(calleeName)) {
          // Imported but not indexed (library or missing file):
          // keep it visible as unresolved.
          const guessId = `unresolved#${calleeName}`;
          if (!nodeByFileAndName.has(guessId)) {
            const guess: GraphNode = {
              id: guessId, name: calleeName, kind: "external",
              range: { file: file.path, startLine: block.node.range.startLine, endLine: block.node.range.startLine },
              entryPoint: false, inputs: [], sideEffects: [], confidence: "unresolved",
            };
            nodes.push(guess);
            nodeByFileAndName.set(guessId, guess);
          }
          addWire(block.node.id, guessId, "unresolved");
        }
      }
    }

    // Route -> handler function, when named in the registration:
    // router.post('/login', loginHandler)
    ROUTE_PATTERN.lastIndex = 0;
    let routeMatch: RegExpExecArray | null;
    while ((routeMatch = ROUTE_PATTERN.exec(scriptText)) !== null) {
      const name = `${routeMatch[1].toUpperCase()} ${normalizeRoutePath(routeMatch[2])}`;
      const routeNode = nodeByFileAndName.get(`${file.path}#route:${name}`);
      if (!routeNode) continue;
      const rest = scriptText.slice(
        routeMatch.index + routeMatch[0].length,
        routeMatch.index + routeMatch[0].length + 160);
      const handlerName = rest.match(
        /^\s*,\s*(?:async\s*)?([A-Za-z_$][\w$]*)\s*[,)]/)?.[1];
      if (!handlerName || ["req", "res", "next"].includes(handlerName)) continue;
      const handler = resolveName(handlerName);
      if (handler && handler.kind === "function") {
        calledIds.add(handler.id);
        addWire(routeNode.id, handler.id, "resolved");
      }
    }

    // Client HTTP calls -> route nodes. Exact method+path resolves;
    // a prefix difference (/api split) or unknown method only guesses.
    const httpCalls: Array<{ method?: string; path: string; index: number }> = [];
    HTTP_CALL_PATTERN.lastIndex = 0;
    let httpMatch: RegExpExecArray | null;
    while ((httpMatch = HTTP_CALL_PATTERN.exec(scriptText)) !== null) {
      httpCalls.push({
        method: httpMatch[1].toUpperCase(),
        path: normalizeRoutePath(httpMatch[2]),
        index: httpMatch.index,
      });
    }
    FETCH_PATTERN.lastIndex = 0;
    while ((httpMatch = FETCH_PATTERN.exec(scriptText)) !== null) {
      const openParen = scriptText.indexOf("(", httpMatch.index);
      const callText = scriptText.slice(openParen, matchingBracket(scriptText, openParen) + 1);
      const method = callText.match(/method\s*:\s*['"]([A-Za-z]+)['"]/)?.[1];
      httpCalls.push({
        method: (method ?? "GET").toUpperCase(),
        path: normalizeRoutePath(httpMatch[1]),
        index: httpMatch.index,
      });
    }
    const genericPattern = /\b(?:api|request|client)\s*\(\s*['"`]([^'"`]+)['"`]/g;
    while ((httpMatch = genericPattern.exec(scriptText)) !== null) {
      const openParen = scriptText.indexOf("(", httpMatch.index);
      const callText = scriptText.slice(openParen, matchingBracket(scriptText, openParen) + 1);
      const method = callText.match(/method\s*:\s*['"]([A-Za-z]+)['"]/)?.[1];
      httpCalls.push({
        method: method?.toUpperCase(),
        path: normalizeRoutePath(httpMatch[1]),
        index: httpMatch.index,
      });
    }
    for (const call of httpCalls) {
      const line = lineAt(scriptText, call.index);
      const owner = enclosingBlock(file, line);
      if (!owner) continue;
      if (!owner.node.sideEffects.includes("network")) {
        owner.node.sideEffects.push("network");
      }
      const exact = routes.find((route) =>
        route.path === call.path && route.method === call.method);
      const suffix = routes.find((route) =>
        route.method === call.method && pathSuffixMatch(route.path, call.path));
      const pathOnly = !call.method
        ? routes.find((route) =>
            route.path === call.path || pathSuffixMatch(route.path, call.path))
        : undefined;
      const target = exact ?? suffix ?? pathOnly;
      if (!target) continue;
      calledIds.add(target.node.id);
      addWire(owner.node.id, target.node.id, exact ? "resolved" : "guessed");
    }

    // Pinia useXStore() at setup top level belongs to the component;
    // inside functions the plain call scan already wired it.
    const storeUsePattern = /\b(use[A-Z][\w$]*Store)\s*\(/g;
    let storeUse: RegExpExecArray | null;
    while ((storeUse = storeUsePattern.exec(scriptText)) !== null) {
      const target = resolveName(storeUse[1]);
      if (!target || target.kind !== "store") continue;
      const owner = enclosingBlock(file, lineAt(scriptText, storeUse.index));
      if (!owner || owner.node.id === target.id) continue;
      calledIds.add(target.id);
      addWire(owner.node.id, target.id, "resolved");
    }

    // JSX handlers are external callers (the user poking the app).
    JSX_HANDLER_PATTERN.lastIndex = 0;
    let handlerMatch: RegExpExecArray | null;
    while ((handlerMatch = JSX_HANDLER_PATTERN.exec(scriptText)) !== null) {
      const target = resolveName(handlerMatch[1]);
      if (!target) continue;
      const external = externalNode(file, lineAt(scriptText, handlerMatch.index));
      addWire(external.id, target.id, "guessed");
      externalTargetIds.add(target.id);
    }

    // Vue template: event handlers and child component usage.
    if (file.path.endsWith(".vue")) {
      const template = vueTemplateBlock(file.text);
      const component = (blocksByFile.get(file.path) ?? [])
        .find((block) => block.node.kind === "component");
      if (template && component) {
        // const auth = useAuthStore() lets @click="auth.logout"
        // resolve to the logout action in the store file.
        const storeVars = new Map<string, string>();
        for (const assignment of scriptText.matchAll(
          /const\s+([A-Za-z_$][\w$]*)\s*=\s*(use[A-Z][\w$]*Store)\s*\(/g)) {
          const storeFile = imports.get(assignment[2]);
          if (storeFile) storeVars.set(assignment[1], storeFile);
        }
        VUE_HANDLER_PATTERN.lastIndex = 0;
        while ((handlerMatch = VUE_HANDLER_PATTERN.exec(template.content)) !== null) {
          const expression = handlerMatch[1];
          let target: GraphNode | undefined;
          if (expression.includes(".")) {
            const [objectName, memberName] = expression.split(".");
            const storeFile = storeVars.get(objectName);
            if (storeFile) {
              target = nodeByFileAndName.get(`${storeFile}#${memberName}`);
            }
          } else {
            target = nodeByFileAndName.get(`${file.path}#${expression}`);
          }
          if (!target) continue;
          const line = lineAt(file.text, template.startOffset + handlerMatch.index);
          const external = externalNode(file, line);
          addWire(external.id, target.id, "guessed");
          externalTargetIds.add(target.id);
        }
        // Child components: <PostCard>, <post-card>. Vuetify v-*
        // and Vue builtins are not project components.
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
            : nodes.find((node) => node.kind === "component" && node.name === name);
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
  for (const blocks of blocksByFile.values()) {
    for (const block of blocks) {
      if (externalTargetIds.has(block.node.id)) block.node.entryPoint = true;
      if (block.node.kind !== "function") continue;
      const handlerLike = /^(handle|on)[A-Z]/.test(block.node.name);
      if (block.exported && (handlerLike || !calledIds.has(block.node.id))) {
        block.node.entryPoint = true;
      }
    }
  }

  return { nodes, wires, filesScanned: files.length, indexMillis: Date.now() - started };
}
