// Structured probe mocks: resolve named types (interface / type alias)
// from workspace sources and build an editable JSON template with
// guessed values, so probing toItemCard(post: DbPost) shows the shape
// of a post instead of a bare text field labelled "DbPost".

import type { SourceFile } from "./indexer.js";
import {
  maskNonCode, matchingBracket, matchingBracketMasked, splitTopLevel,
} from "./lex.ts";

export { matchingBracket, splitTopLevel };

export interface TypeField {
  name: string;
  typeText: string;
  optional: boolean;
}

export interface TypeDeclaration {
  name: string;
  file: string;
  fields?: TypeField[]; // set for interface / object type alias
  aliasOf?: string; // set for type X = <other type text>
  extendsNames?: string[]; // interface extends A, B
  typeParams?: string[]; // generic parameter names, in order
}

// Parse the fields inside an object type body: "id: number; tags?: string[]".
// Method signatures and index signatures are skipped; they have no
// JSON mock value.
export function parseTypeFields(body: string): TypeField[] {
  const fields: TypeField[] = [];
  // Fields end with ; or , or a newline at depth zero. Masked text
  // decides depth, so separators in strings never split a field.
  const masked = maskNonCode(body);
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    if (masked.startsWith("=>", i)) { i++; continue; }
    if ("([{<".includes(ch)) depth++;
    else if (")]}>".includes(ch)) depth = Math.max(0, depth - 1);
    else if ((ch === ";" || ch === "," || ch === "\n") && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  // A union/intersection continuation line belongs to the field
  // before it: imagePath: string\n  | null
  const mergedParts: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if ((trimmed.startsWith("|") || trimmed.startsWith("&"))
      && mergedParts.length > 0) {
      mergedParts[mergedParts.length - 1] += ` ${trimmed}`;
    } else if (trimmed) {
      mergedParts.push(part);
    }
  }
  for (const part of mergedParts) {
    const indexSig = part.trim().match(
      /^\[[\p{L}_$][\p{L}\p{N}_$]*\s*:\s*string\]\s*:\s*([\s\S]+)$/u);
    if (indexSig) {
      fields.push({ name: "key", optional: false, typeText: indexSig[1].trim() });
      continue;
    }
    // Quoted keys keep their exact name: 'content-type': string,
    // "x-custom"?: number.
    const match = part.trim().match(
      /^(?:readonly\s+)?(?:'([^']+)'|"([^"]+)"|([\p{L}_$][\p{L}\p{N}_$]*))(\?)?\s*:\s*([\s\S]+)$/u);
    if (!match) continue;
    fields.push({
      name: match[1] ?? match[2] ?? match[3],
      optional: match[4] === "?",
      typeText: match[5].trim(),
    });
  }
  return fields;
}

const INTERFACE_PATTERN =
  /(?:^|[\n;{}])\s*(?:export\s+)?(?:declare\s+)?interface\s+([\p{L}_$][\p{L}\p{N}_$]*)/gu;
const TYPE_ALIAS_PATTERN =
  /(?:^|[\n;{}])\s*(?:export\s+)?(?:declare\s+)?type\s+([\p{L}_$][\p{L}\p{N}_$]*)/gu;

// Generic parameter names inside <...>: T, U extends string, V = number.
function typeParamNames(text: string, open: number): string[] {
  const close = matchingBracket(text, open);
  return splitTopLevel(text.slice(open + 1, close), ",")
    .map((part) => part.trim().match(/^(?:in\s+|out\s+)?([\p{L}_$][\p{L}\p{N}_$]*)/u)?.[1] ?? "")
    .filter(Boolean);
}

// Collect interface and type alias declarations from every file.
// Patterns run on masked text so declarations inside strings or
// comments never register; slices come from the original text.
export function collectTypeDeclarations(
  files: SourceFile[],
  maskedByPath?: Map<string, string>,
): Map<string, TypeDeclaration[]> {
  const byName = new Map<string, TypeDeclaration[]>();
  const add = (decl: TypeDeclaration) => {
    const list = byName.get(decl.name) ?? [];
    list.push(decl);
    byName.set(decl.name, list);
  };
  for (const file of files) {
    const masked = maskedByPath?.get(file.path) ?? maskNonCode(file.text);
    INTERFACE_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = INTERFACE_PATTERN.exec(masked)) !== null) {
      let at = match.index + match[0].length;
      let typeParams: string[] = [];
      const genericAt = masked.slice(at).match(/^\s*</);
      if (genericAt) {
        const open = at + genericAt[0].length - 1;
        typeParams = typeParamNames(file.text, open);
        at = matchingBracketMasked(masked, open) + 1;
      }
      // Body brace after generic constraints and heritage; a {
      // inside <...> is a constraint object type, not the body.
      let openBrace = -1;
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
          openBrace = i;
          break;
        } else if (ch === ";" && angleDepth === 0) break;
      }
      if (openBrace === -1) continue;
      const heritage = masked.slice(at, openBrace);
      const extendsMatch = heritage.match(/extends\s+([\s\S]+)$/);
      const extendsNames = extendsMatch
        ? splitTopLevel(extendsMatch[1], ",")
            .map((part) => part.trim().match(/^([\p{L}_$][\p{L}\p{N}_$]*)/u)?.[1] ?? "")
            .filter(Boolean)
        : [];
      const closeBrace = matchingBracketMasked(masked, openBrace);
      add({
        name: match[1],
        file: file.path,
        fields: parseTypeFields(file.text.slice(openBrace + 1, closeBrace)),
        extendsNames,
        typeParams,
      });
    }
    TYPE_ALIAS_PATTERN.lastIndex = 0;
    while ((match = TYPE_ALIAS_PATTERN.exec(masked)) !== null) {
      let at = match.index + match[0].length;
      let typeParams: string[] = [];
      const genericAt = masked.slice(at).match(/^\s*</);
      if (genericAt) {
        const open = at + genericAt[0].length - 1;
        typeParams = typeParamNames(file.text, open);
        at = matchingBracketMasked(masked, open) + 1;
      }
      const equals = masked.slice(at).match(/^\s*=\s*/);
      if (!equals) continue;
      const restStart = at + equals[0].length;
      const rest = file.text.slice(restStart);
      const maskedRest = masked.slice(restStart);
      // A bare object alias keeps its fields; an object alias with
      // a suffix ({ id: number } & Audited, { id: number }[],
      // { id: number } | null) keeps the whole type expression,
      // or the template would truncate to the first object.
      const objectClose = maskedRest.startsWith("{")
        ? matchingBracket(rest, 0) : -1;
      const afterObject = objectClose >= 0
        ? maskedRest.slice(objectClose + 1).trimStart() : "";
      if (objectClose >= 0
        && (afterObject === "" || afterObject.startsWith(";")
          || afterObject.startsWith("\n"))) {
        add({
          name: match[1],
          file: file.path,
          fields: parseTypeFields(rest.slice(1, objectClose)),
          typeParams,
        });
      } else {
        // Alias to another type: take up to the semicolon at depth
        // zero, or the end of the line when there is no semicolon.
        // A leading-pipe union spans lines, so keep going while
        // lines start with | or &.
        let depth = 0;
        let end = maskedRest.length;
        for (let i = 0; i < maskedRest.length; i++) {
          const ch = maskedRest[i];
          if (maskedRest.startsWith("=>", i)) { i++; continue; }
          if ("([{<".includes(ch)) depth++;
          else if (")]}>".includes(ch)) {
            if (depth === 0) { end = i; break; }
            depth--;
          }
          else if (depth === 0 && ch === ";") { end = i; break; }
          else if (depth === 0 && ch === "\n") {
            const nextLine = maskedRest.slice(i + 1).match(/^\s*(\S)/)?.[1];
            if (nextLine !== "|" && nextLine !== "&") { end = i; break; }
          }
        }
        const aliasOf = rest.slice(0, end).trim();
        if (aliasOf) add({ name: match[1], file: file.path, aliasOf, typeParams });
      }
    }
  }
  return byName;
}

// --- Drizzle tables: typeof posts.$inferSelect resolves to columns ---

export interface DrizzleTable {
  name: string; // variable name, e.g. posts
  file: string;
  fields: TypeField[]; // typeText holds the guessed JSON kind
}

const TABLE_PATTERN =
  /(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*(?::[^=]+)?=\s*(?:sqliteTable|pgTable|mysqlTable)\s*\(/gu;

const COLUMN_GUESSES: Record<string, unknown> = {
  integer: 0, real: 0, numeric: 0, serial: 0, bigserial: 0,
  smallint: 0, bigint: 0, doublePrecision: 0, decimal: 0,
  text: "", varchar: "", char: "", uuid: "", time: "", interval: "",
  boolean: false,
  timestamp: "2027-01-01T00:00:00.000Z",
  date: "2027-01-01T00:00:00.000Z",
  datetime: "2027-01-01T00:00:00.000Z",
  json: {}, jsonb: {},
  blob: "", bytea: "",
};

// Guessed mock value for one column definition expression:
// integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(...)
function columnGuess(expression: string): unknown {
  if (/\.array\s*\(/.test(expression)) return [];
  const mode = expression.match(/mode\s*:\s*['"](\w+)['"]/)?.[1];
  if (mode === "timestamp" || mode === "date" || mode === "timestamp_ms") {
    return "2027-01-01T00:00:00.000Z";
  }
  if (mode === "json") return {};
  if (mode === "boolean") return false;
  // Builder is the last name before the call: integer(...), or the
  // callback form t.integer(...) / table.varchar(...).
  const builder = expression.trim()
    .match(/([\p{L}_$][\p{L}\p{N}_$]*)\s*\(/u)?.[1] ?? "";
  const guess = COLUMN_GUESSES[builder];
  // Clone objects so fields never share one {} instance.
  return guess && typeof guess === "object" ? { ...guess } : guess ?? "";
}

// Collect drizzle table definitions from every file. The columns
// object is the second argument, either directly or returned from
// a callback: sqliteTable('t', (t) => ({ id: t.integer() })).
export function collectDrizzleTables(
  files: SourceFile[],
  maskedByPath?: Map<string, string>,
): Map<string, DrizzleTable[]> {
  const byName = new Map<string, DrizzleTable[]>();
  for (const file of files) {
    const masked = maskedByPath?.get(file.path) ?? maskNonCode(file.text);
    TABLE_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = TABLE_PATTERN.exec(masked)) !== null) {
      const openParen = match.index + match[0].length - 1;
      const closeParen = matchingBracketMasked(masked, openParen);
      const args = splitTopLevel(
        file.text.slice(openParen + 1, closeParen), ",");
      let columnsArg = args.find((arg) => arg.trim().startsWith("{"));
      if (!columnsArg) {
        // Callback form: find the object it returns.
        const callback = args.find((arg) => arg.includes("=>"));
        if (callback) {
          const maskedCallback = maskNonCode(callback);
          const arrow = maskedCallback.indexOf("=>");
          const brace = maskedCallback.indexOf("{", arrow);
          if (brace !== -1) {
            // ({ ... }) returns the object; { return { ... } }
            // wraps it in a block, so look for the return object.
            const returned = maskedCallback.slice(brace)
              .match(/^\{\s*return\s*(\{)/);
            const objectAt = returned
              ? brace + (returned.index ?? 0) + returned[0].length - 1
              : brace;
            columnsArg = callback.slice(
              objectAt, matchingBracket(callback, objectAt) + 1);
          }
        }
      }
      if (!columnsArg) continue;
      const body = columnsArg.trim().slice(1, -1);
      const fields: TypeField[] = [];
      for (const part of splitTopLevel(body, ",")) {
        const entry = part.trim().match(
          /^(?:'([^']+)'|"([^"]+)"|([\p{L}_$][\p{L}\p{N}_$]*))\s*:\s*([\s\S]+)$/u);
        if (!entry) continue;
        fields.push({
          name: entry[1] ?? entry[2] ?? entry[3],
          optional: false,
          typeText: JSON.stringify(columnGuess(entry[4])),
        });
      }
      if (fields.length === 0) continue;
      const list = byName.get(match[1]) ?? [];
      list.push({ name: match[1], file: file.path, fields });
      byName.set(match[1], list);
    }
  }
  return byName;
}

const SCALAR_GUESSES: Record<string, unknown> = {
  string: "",
  number: 0,
  int: 0,
  float: 0,
  bigint: 0,
  boolean: false,
  Date: "2027-01-01T00:00:00.000Z",
  unknown: null,
  any: null,
  object: {},
  null: null,
  undefined: null,
  void: null,
  never: null,
};

export interface MockTemplate {
  // Pretty JSON text for the form, when the type is structured.
  template?: string;
  // Plain note: where the type resolved from, or that it did not.
  note?: string;
}

// Template budgets: a DAG of types (A holds two B, B holds two C...)
// or a 20k-deep alias chain must not build an exponential or
// stack-deep template. Past the budget the template is capped and
// the note says so, instead of hanging the indexer.
const MOCK_BUDGET = { maxNodes: 2000, maxChars: 100_000, maxDepth: 12 };

interface ResolveContext {
  budget: { nodes: number; chars: number; truncated: boolean };
  declarations: Map<string, TypeDeclaration[]>;
  tables: Map<string, DrizzleTable[]>;
  // Set when a drizzle table supplied the fields, for the panel note.
  tableNote?: string;
  // Preferred files in order: the node's own file, then files it
  // imports the type from. Any other file is the last resort.
  preferredFiles: string[];
  unresolved: string[];
}

// Pick the declaration for a name: preferred file first, else the
// only candidate, else the first candidate (note says where from).
function findDeclaration(
  name: string,
  context: ResolveContext,
): TypeDeclaration | undefined {
  const candidates = context.declarations.get(name) ?? [];
  for (const file of context.preferredFiles) {
    const hit = candidates.find((candidate) => candidate.file === file);
    if (hit) return hit;
  }
  return candidates[0];
}

// Guessed JSON value for a written type. seen guards recursive types.
function guessValue(
  typeText: string,
  context: ResolveContext,
  seen: Set<string>,
  depth = 0,
): unknown {
  context.budget.nodes++;
  context.budget.chars += typeText.length;
  if (depth > MOCK_BUDGET.maxDepth
    || context.budget.nodes > MOCK_BUDGET.maxNodes
    || context.budget.chars > MOCK_BUDGET.maxChars) {
    context.budget.truncated = true;
    return null;
  }
  let text = typeText.trim().replace(/^readonly\s+/, "");
  if (text.startsWith("(") && matchingBracket(text, 0) === text.length - 1) {
    text = text.slice(1, -1).trim();
  }
  // Promise<T> probes as T; the probe awaits the chain either way.
  const promise = text.match(/^Promise\s*</);
  if (promise) {
    const open = text.indexOf("<");
    text = text.slice(open + 1, matchingBracket(text, open)).trim();
  }
  // Drizzle inferred row type: typeof posts.$inferSelect / $inferInsert.
  const inferred = text.match(
    /^typeof\s+([\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)*)\.\$(?:inferSelect|inferInsert)$/u);
  if (inferred) {
    const tableName = inferred[1].split(".").pop() as string;
    const candidates = context.tables.get(tableName) ?? [];
    const table = candidates.find(
      (candidate) => context.preferredFiles.includes(candidate.file))
      ?? candidates[0];
    if (!table) {
      context.unresolved.push(text);
      return {};
    }
    context.tableNote = `${tableName} table in ${table.file}`;
    return fieldsToValue(table.fields, context, seen, depth);
  }
  // Union: first member that is not null/undefined.
  const union = splitTopLevel(text, "|").map((part) => part.trim());
  if (union.length > 1) {
    const picked = union.find((part) => part !== "null" && part !== "undefined")
      ?? union[0];
    return guessValue(picked, context, seen, depth + 1);
  }
  // Intersection of object types: merge the fields.
  const intersection = splitTopLevel(text, "&").map((part) => part.trim());
  if (intersection.length > 1) {
    const merged: Record<string, unknown> = {};
    for (const part of intersection) {
      if (context.budget.truncated) break;
      const value = guessValue(part, context, seen, depth + 1);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        Object.assign(merged, value);
      }
    }
    return merged;
  }
  // Literal types guess themselves.
  const literal = text.match(/^'([^']*)'$/) ?? text.match(/^"([^"]*)"$/);
  if (literal) return literal[1];
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  if (text === "true" || text === "false") return text === "true";
  // Arrays: one element when the element is structured, else empty.
  const arrayOf = text.match(/^Array\s*</) ?? text.match(/^ReadonlyArray\s*</);
  if (arrayOf) {
    const open = text.indexOf("<");
    const inner = text.slice(open + 1, matchingBracket(text, open)).trim();
    return isStructured(inner, context) ? [guessValue(inner, context, seen, depth + 1)] : [];
  }
  if (text.endsWith("[]")) {
    const inner = text.slice(0, -2).trim().replace(/^\((.*)\)$/, "$1");
    return isStructured(inner, context) ? [guessValue(inner, context, seen, depth + 1)] : [];
  }
  // Tuple: guess each position.
  if (text.startsWith("[") && text.endsWith("]")) {
    return splitTopLevel(text.slice(1, -1), ",")
      .filter((part) => part.trim())
      .slice(0, Math.max(0, MOCK_BUDGET.maxNodes - context.budget.nodes))
      .map((part) => guessValue(part, context, seen, depth + 1));
  }
  // Inline object type.
  if (text.startsWith("{")) {
    const close = matchingBracket(text, 0);
    return fieldsToValue(parseTypeFields(text.slice(1, close)), context, seen, depth);
  }
  // Utility types: unwrap, pick/omit fields, or show one example
  // entry so the shape is editable instead of an empty object.
  const utility = text.match(
    /^(Record|Map|Set|Partial|Required|Readonly|Pick|Omit|NonNullable|Awaited)\s*</);
  if (utility) {
    const open = text.indexOf("<");
    const inner = text.slice(open + 1, matchingBracket(text, open));
    const args = splitTopLevel(inner, ",").map((part) => part.trim());
    const kind = utility[1];
    if (kind === "Partial" || kind === "Required" || kind === "Readonly"
      || kind === "NonNullable" || kind === "Awaited") {
      return guessValue(args[0], context, seen, depth + 1);
    }
    if (kind === "Set") {
      return args[0] ? [guessValue(args[0], context, seen, depth + 1)] : [];
    }
    if (kind === "Record" || kind === "Map") {
      // One example entry: literal key types name their keys,
      // string keys get a placeholder "key". Map templates are
      // JSON objects; the probe revives them into a real Map.
      const keys = splitTopLevel(args[0] ?? "string", "|")
        .map((part) => part.trim().replace(/^['"]|['"]$/g, ""))
        .filter((part) => part && part !== "string" && part !== "number");
      const value: Record<string, unknown> = {};
      for (const key of (keys.length ? keys : ["key"])
        .slice(0, Math.max(0, MOCK_BUDGET.maxNodes - context.budget.nodes))) {
        value[key] = guessValue(args[1] ?? "unknown", context, seen, depth + 1);
      }
      return value;
    }
    // Pick<T, 'a' | 'b'> keeps named fields; Omit drops them.
    const base = guessValue(args[0], context, seen, depth + 1);
    if (!base || typeof base !== "object" || Array.isArray(base)) return {};
    const named = splitTopLevel(args[1] ?? "", "|")
      .map((part) => part.trim().replace(/^['"]|['"]$/g, ""))
      .filter(Boolean);
    const picked: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(base)) {
      if (kind === "Pick" ? named.includes(key) : !named.includes(key)) {
        picked[key] = value;
      }
    }
    return picked;
  }
  const bare = text.match(/^([\p{L}_$][\p{L}\p{N}_$]*)(?:<([\s\S]*)>)?$/u);
  if (bare) {
    const name = bare[1];
    if (name in SCALAR_GUESSES) return SCALAR_GUESSES[name];
    if (seen.has(name)) return {};
    const declaration = findDeclaration(name, context);
    if (!declaration) {
      context.unresolved.push(name);
      return {};
    }
    const nextSeen = new Set([...seen, name]);
    // Generic instantiation: Box<number> substitutes number for T
    // in the declaration's fields and alias target.
    const typeArgs = bare[2]
      ? splitTopLevel(bare[2], ",").map((part) => part.trim())
      : [];
    const substitution = new Map<string, string>();
    (declaration.typeParams ?? []).forEach((param, index) => {
      if (typeArgs[index]) substitution.set(param, typeArgs[index]);
    });
    const substitute = (typeText: string): string => {
      let result = typeText;
      for (const [param, arg] of substitution) {
        result = result.replace(
          new RegExp(`\\b${param}\\b`, "g"), arg);
      }
      return result;
    };
    if (declaration.aliasOf) {
      return guessValue(substitute(declaration.aliasOf), context, nextSeen, depth + 1);
    }
    const value: Record<string, unknown> = {};
    for (const parentName of declaration.extendsNames ?? []) {
      const parent = guessValue(substitute(parentName), context, nextSeen, depth + 1);
      if (parent && typeof parent === "object") Object.assign(value, parent);
    }
    const fields = (declaration.fields ?? []).map((field) => ({
      ...field, typeText: substitute(field.typeText),
    }));
    Object.assign(value, fieldsToValue(fields, context, nextSeen, depth));
    return value;
  }
  // Anything else (function types, typeof, conditional types):
  // honest empty object, the user edits the JSON.
  context.unresolved.push(text);
  return {};
}

function fieldsToValue(
  fields: TypeField[],
  context: ResolveContext,
  seen: Set<string>,
  depth = 0,
): Record<string, unknown> {
  const value: Record<string, unknown> = {};
  for (const field of fields) {
    if (context.budget.nodes > MOCK_BUDGET.maxNodes
      || context.budget.chars > MOCK_BUDGET.maxChars) {
      context.budget.truncated = true;
      break;
    }
    // __proto__ as a field name must become an own property, not
    // silently retarget the template object's prototype.
    Object.defineProperty(value, field.name, {
      value: guessValue(field.typeText, context, seen, depth + 1),
      enumerable: true, writable: true, configurable: true,
    });
  }
  return value;
}

// True when a type deserves the structured JSON field instead of a
// plain scalar field: named types, inline objects, arrays of those.
export function isStructured(
  typeText: string,
  context?: ResolveContext,
  depth = 0,
): boolean {
  // string[][][][]... nested 50k deep is structured; say so without
  // recursing to the bottom of it.
  if (depth > 100) return true;
  // Absurdly long type text (Array<Array<... 20k deep) is
  // structured; do not bracket-scan it level by level.
  if (typeText.length > 5000) return true;
  const text = typeText.trim().replace(/^readonly\s+/, "");
  if (/^typeof\s+[\w$.]+\.\$(?:inferSelect|inferInsert)$/.test(text)) return true;
  if (text.startsWith("{") || text.startsWith("[")) return true;
  if (/^(Record|Map|Set|Partial|Required|Readonly|Pick|Omit)\s*</.test(text)) return true;
  if (text.endsWith("[]")) return isStructured(text.slice(0, -2), context, depth + 1);
  const arrayOf = text.match(/^(?:Array|ReadonlyArray|Promise)\s*</);
  if (arrayOf) {
    const open = text.indexOf("<");
    return isStructured(text.slice(open + 1, matchingBracket(text, open)), context, depth + 1);
  }
  const union = splitTopLevel(text, "|").map((part) => part.trim());
  if (union.length > 1) {
    const picked = union.find((part) => part !== "null" && part !== "undefined");
    return picked ? isStructured(picked, context, depth + 1) : false;
  }
  if (splitTopLevel(text, "&").length > 1) return true;
  const bare = text.match(/^([\p{L}_$][\p{L}\p{N}_$]*)(?:<[\s\S]*>)?$/u);
  if (!bare) return false;
  if (bare[1] in SCALAR_GUESSES) return false;
  if (/^'[^']*'$/.test(text) || /^"[^"]*"$/.test(text)) return false;
  return true;
}

// Build the probe form template for one input type.
// preferredFiles: node's file first, then import sources for the type.
export function mockTemplateForType(
  typeText: string,
  declarations: Map<string, TypeDeclaration[]>,
  preferredFiles: string[],
  tables: Map<string, DrizzleTable[]> = new Map(),
): MockTemplate {
  if (!isStructured(typeText)) return {};
  const context: ResolveContext = {
    declarations, tables, preferredFiles, unresolved: [],
    budget: { nodes: 0, chars: 0, truncated: false },
  };
  const value = guessValue(typeText, context, new Set());
  const template = JSON.stringify(value, null, 2);
  const bare = typeText.trim().match(/^([\p{L}_$][\p{L}\p{N}_$]*)/u);
  let note: string | undefined;
  if (context.unresolved.length > 0) {
    note = `Type ${[...new Set(context.unresolved)].join(", ")} not found in the workspace. Edit the JSON by hand.`;
  } else if (bare && context.tableNote) {
    note = `${bare[1]} from ${context.tableNote}`;
  } else if (bare) {
    const declaration = findDeclaration(bare[1], context);
    if (declaration) note = `${bare[1]} from ${declaration.file}`;
  }
  if (context.budget.truncated) {
    const capped =
      `Template capped (depth ${MOCK_BUDGET.maxDepth}, ` +
      `${MOCK_BUDGET.maxNodes} values): the type is deeper or wider ` +
      "than a readable mock. Edit the JSON by hand.";
    note = note ? `${note} ${capped}` : capped;
  }
  return { template, note };
}
