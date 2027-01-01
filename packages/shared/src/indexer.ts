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

// Find function blocks in one file.
function findBlocks(file: SourceFile): FoundBlock[] {
  const blocks: FoundBlock[] = [];
  for (const pattern of FUNCTION_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(file.text)) !== null) {
      const exported = Boolean(match[1]);
      const name = match[2];
      const openParen = match.index + match[0].length - 1;
      const closeParen = matchingBracket(file.text, openParen);
      const paramText = file.text.slice(openParen + 1, closeParen);
      const openBrace = file.text.indexOf("{", closeParen);
      const closeBrace = closingBrace(file.text, openBrace);
      const bodyText = file.text.slice(openBrace, closeBrace + 1);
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
            startLine: lineAt(file.text, match.index),
            endLine: lineAt(file.text, closeBrace),
          },
          entryPoint: false,
          inputs: parseInputs(paramText),
          sideEffects,
          confidence: "resolved",
        },
      });
    }
  }
  return blocks;
}

// Map imported names to the file they come from, when the path is relative.
function importMap(file: SourceFile, knownPaths: Set<string>): Map<string, string> {
  const map = new Map<string, string>();
  IMPORT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = IMPORT_PATTERN.exec(file.text)) !== null) {
    const source = match[4];
    if (!source.startsWith(".")) continue;
    const dir = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "";
    const base = normalizePath(`${dir}/${source}`);
    const target = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.jsx`,
      base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx")]
      .find((candidate) => knownPaths.has(candidate));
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

// Build the graph index for a set of source files.
export function indexFiles(files: SourceFile[]): GraphIndex {
  const started = Date.now();
  const knownPaths = new Set(files.map((file) => file.path));
  const blocksByFile = new Map<string, FoundBlock[]>();
  const nodes: GraphNode[] = [];
  const wires: GraphWire[] = [];

  for (const file of files) {
    const blocks = findBlocks(file);
    blocksByFile.set(file.path, blocks);
    nodes.push(...blocks.map((block) => block.node));
  }

  // Structured probe mocks: resolve each input's named type against
  // interface/type declarations, preferring the node's own file and
  // the file the type was imported from.
  const declarations = collectTypeDeclarations(files);
  const tables = collectDrizzleTables(files);
  for (const file of files) {
    const imports = importMap(file, knownPaths);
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

  for (const file of files) {
    const imports = importMap(file, knownPaths);
    for (const block of blocksByFile.get(file.path) ?? []) {
      CALL_PATTERN.lastIndex = 0;
      let match: RegExpExecArray | null;
      const seen = new Set<string>();
      while ((match = CALL_PATTERN.exec(block.bodyText)) !== null) {
        const calleeName = match[1];
        if (calleeName === block.node.name || NOT_CALLS.has(calleeName)) continue;
        const local = nodeByFileAndName.get(`${file.path}#${calleeName}`);
        const importedFile = imports.get(calleeName);
        const imported = importedFile
          ? nodeByFileAndName.get(`${importedFile}#${calleeName}`)
          : undefined;
        const target = local ?? imported;
        if (target) {
          if (seen.has(target.id)) continue;
          seen.add(target.id);
          calledIds.add(target.id);
          wires.push({ fromId: block.node.id, toId: target.id, confidence: "resolved" });
        } else if (imports.has(calleeName) || /^[a-z]/.test(calleeName)) {
          // A call we cannot place: keep it visible as unresolved only when
          // it looks like project code, to avoid flooding the graph.
          const guessId = `unresolved#${calleeName}`;
          if (!nodeByFileAndName.has(guessId) && imports.has(calleeName)) {
            const guess: GraphNode = {
              id: guessId, name: calleeName, kind: "external",
              range: { file: file.path, startLine: block.node.range.startLine, endLine: block.node.range.startLine },
              entryPoint: false, inputs: [], sideEffects: [], confidence: "unresolved",
            };
            nodes.push(guess);
            nodeByFileAndName.set(guessId, guess);
          }
          if (imports.has(calleeName) && !seen.has(guessId)) {
            seen.add(guessId);
            wires.push({ fromId: block.node.id, toId: guessId, confidence: "unresolved" });
          }
        }
      }
    }

    // Routes are entry points with their own node.
    ROUTE_PATTERN.lastIndex = 0;
    let routeMatch: RegExpExecArray | null;
    while ((routeMatch = ROUTE_PATTERN.exec(file.text)) !== null) {
      const name = `${routeMatch[1].toUpperCase()} ${routeMatch[2]}`;
      const line = lineAt(file.text, routeMatch.index);
      nodes.push({
        id: `${file.path}#route:${name}`, name, kind: "route",
        range: { file: file.path, startLine: line, endLine: line },
        entryPoint: true, inputs: [], sideEffects: ["network"], confidence: "resolved",
      });
    }

    // JSX handlers are external callers (the user poking the app).
    JSX_HANDLER_PATTERN.lastIndex = 0;
    let handlerMatch: RegExpExecArray | null;
    while ((handlerMatch = JSX_HANDLER_PATTERN.exec(file.text)) !== null) {
      const calleeName = handlerMatch[1];
      const imports2 = imports;
      const targetFile = imports2.get(calleeName) ?? file.path;
      const target = nodeByFileAndName.get(`${targetFile}#${calleeName}`);
      if (!target) continue;
      const line = lineAt(file.text, handlerMatch.index);
      const externalId = `${file.path}#external:${line}`;
      if (!nodeByFileAndName.has(externalId)) {
        const external: GraphNode = {
          id: externalId, name: "User action", kind: "external",
          range: { file: file.path, startLine: line, endLine: line },
          entryPoint: true, inputs: [], sideEffects: [], confidence: "guessed",
        };
        nodes.push(external);
        nodeByFileAndName.set(externalId, external);
      }
      wires.push({ fromId: externalId, toId: target.id, confidence: "guessed" });
      externalTargetIds.add(target.id);
    }
  }

  // Exported blocks nobody calls are entry points.
  for (const blocks of blocksByFile.values()) {
    for (const block of blocks) {
      const handlerLike = /^(handle|on)[A-Z]/.test(block.node.name);
      if (block.exported && (handlerLike || !calledIds.has(block.node.id) || externalTargetIds.has(block.node.id))) {
        block.node.entryPoint = true;
      }
    }
  }

  return { nodes, wires, filesScanned: files.length, indexMillis: Date.now() - started };
}
