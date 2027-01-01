// Structured probe mocks: resolve named types (interface / type alias)
// from workspace sources and build an editable JSON template with
// guessed values, so probing toPostCard(post: DbPost) shows the shape
// of a post instead of a bare text field labelled "DbPost".

import type { SourceFile } from "./indexer.js";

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
}

// Split on a separator that sits at bracket depth zero.
// Strings and template literals are skipped over.
export function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuoted(text, i) - 1;
      continue;
    }
    if (text.startsWith("=>", i)) { i++; continue; }
    if ("([{<".includes(ch)) depth++;
    else if (")]}>".includes(ch)) depth = Math.max(0, depth - 1);
    else if (ch === separator && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

// Index just past the quoted string starting at start.
function skipQuoted(text: string, start: number): number {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === quote) return i + 1;
  }
  return text.length;
}

// Index of the closing bracket matching the opening bracket at openIndex.
export function matchingBracket(text: string, openIndex: number): number {
  const pairs: Record<string, string> = { "{": "}", "(": ")", "[": "]", "<": ">" };
  const open = text[openIndex];
  const close = pairs[open];
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuoted(text, i) - 1;
      continue;
    }
    if (open === "<" && text.startsWith("=>", i)) { i++; continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length - 1;
}

// Parse the fields inside an object type body: "id: number; tags?: string[]".
// Method signatures and index signatures are skipped; they have no
// JSON mock value.
export function parseTypeFields(body: string): TypeField[] {
  const fields: TypeField[] = [];
  // Fields end with ; or , or a newline at depth zero.
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuoted(body, i) - 1;
      continue;
    }
    if (body.startsWith("=>", i)) { i++; continue; }
    if ("([{<".includes(ch)) depth++;
    else if (")]}>".includes(ch)) depth = Math.max(0, depth - 1);
    else if ((ch === ";" || ch === "," || ch === "\n") && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  for (const part of parts) {
    const match = part.trim().match(
      /^(?:readonly\s+)?['"]?([A-Za-z_$][\w$]*)['"]?(\?)?\s*:\s*([\s\S]+)$/);
    if (!match) continue;
    fields.push({
      name: match[1],
      optional: match[2] === "?",
      typeText: match[3].trim(),
    });
  }
  return fields;
}

const INTERFACE_PATTERN =
  /(?:^|\n)\s*(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)(?:<[^>]*>)?(?:\s+extends\s+([^{]+))?\s*\{/g;
const TYPE_ALIAS_PATTERN =
  /(?:^|\n)\s*(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)(?:<[^>]*>)?\s*=\s*/g;

// Collect interface and type alias declarations from every file.
export function collectTypeDeclarations(
  files: SourceFile[],
): Map<string, TypeDeclaration[]> {
  const byName = new Map<string, TypeDeclaration[]>();
  const add = (decl: TypeDeclaration) => {
    const list = byName.get(decl.name) ?? [];
    list.push(decl);
    byName.set(decl.name, list);
  };
  for (const file of files) {
    INTERFACE_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = INTERFACE_PATTERN.exec(file.text)) !== null) {
      const openBrace = match.index + match[0].length - 1;
      const closeBrace = matchingBracket(file.text, openBrace);
      const extendsNames = match[2]
        ? splitTopLevel(match[2], ",")
            .map((part) => part.trim().match(/^([A-Za-z_$][\w$]*)/)?.[1] ?? "")
            .filter(Boolean)
        : [];
      add({
        name: match[1],
        file: file.path,
        fields: parseTypeFields(file.text.slice(openBrace + 1, closeBrace)),
        extendsNames,
      });
    }
    TYPE_ALIAS_PATTERN.lastIndex = 0;
    while ((match = TYPE_ALIAS_PATTERN.exec(file.text)) !== null) {
      const rest = file.text.slice(match.index + match[0].length);
      if (rest.startsWith("{")) {
        const closeBrace = matchingBracket(rest, 0);
        add({
          name: match[1],
          file: file.path,
          fields: parseTypeFields(rest.slice(1, closeBrace)),
        });
      } else {
        // Alias to another type: take up to the semicolon at depth zero,
        // or the end of the line when there is no semicolon.
        let depth = 0;
        let end = rest.length;
        for (let i = 0; i < rest.length; i++) {
          const ch = rest[i];
          if (ch === "'" || ch === '"' || ch === "`") {
            i = skipQuoted(rest, i) - 1;
            continue;
          }
          if ("([{<".includes(ch)) depth++;
          else if (")]}>".includes(ch)) depth = Math.max(0, depth - 1);
          else if (depth === 0 && (ch === ";" || ch === "\n")) {
            end = i;
            break;
          }
        }
        const aliasOf = rest.slice(0, end).trim();
        if (aliasOf) add({ name: match[1], file: file.path, aliasOf });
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
  /(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:sqliteTable|pgTable|mysqlTable)\s*\(/g;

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
  const builder = expression.trim().match(/^([A-Za-z_$][\w$]*)/)?.[1] ?? "";
  const guess = COLUMN_GUESSES[builder];
  // Clone objects so fields never share one {} instance.
  return guess && typeof guess === "object" ? { ...guess } : guess ?? "";
}

// Collect drizzle table definitions from every file. The columns
// object is the second argument; field names are its keys.
export function collectDrizzleTables(
  files: SourceFile[],
): Map<string, DrizzleTable[]> {
  const byName = new Map<string, DrizzleTable[]>();
  for (const file of files) {
    TABLE_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = TABLE_PATTERN.exec(file.text)) !== null) {
      const openParen = match.index + match[0].length - 1;
      const closeParen = matchingBracket(file.text, openParen);
      const args = splitTopLevel(
        file.text.slice(openParen + 1, closeParen), ",");
      const columnsArg = args.find((arg) => arg.trim().startsWith("{"));
      if (!columnsArg) continue;
      const body = columnsArg.trim().slice(1, -1);
      const fields: TypeField[] = [];
      for (const part of splitTopLevel(body, ",")) {
        const entry = part.trim().match(
          /^['"]?([A-Za-z_$][\w$]*)['"]?\s*:\s*([\s\S]+)$/);
        if (!entry) continue;
        fields.push({
          name: entry[1],
          optional: false,
          typeText: JSON.stringify(columnGuess(entry[2])),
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

interface ResolveContext {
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
): unknown {
  let text = typeText.trim().replace(/^readonly\s+/, "");
  // Promise<T> probes as T; the probe awaits the chain either way.
  const promise = text.match(/^Promise\s*</);
  if (promise) {
    const open = text.indexOf("<");
    text = text.slice(open + 1, matchingBracket(text, open)).trim();
  }
  // Drizzle inferred row type: typeof posts.$inferSelect / $inferInsert.
  const inferred = text.match(
    /^typeof\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.\$(?:inferSelect|inferInsert)$/);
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
    return fieldsToValue(table.fields, context, seen);
  }
  // Union: first member that is not null/undefined.
  const union = splitTopLevel(text, "|").map((part) => part.trim());
  if (union.length > 1) {
    const picked = union.find((part) => part !== "null" && part !== "undefined")
      ?? union[0];
    return guessValue(picked, context, seen);
  }
  // Intersection of object types: merge the fields.
  const intersection = splitTopLevel(text, "&").map((part) => part.trim());
  if (intersection.length > 1) {
    const merged: Record<string, unknown> = {};
    for (const part of intersection) {
      const value = guessValue(part, context, seen);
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
    return isStructured(inner, context) ? [guessValue(inner, context, seen)] : [];
  }
  if (text.endsWith("[]")) {
    const inner = text.slice(0, -2).trim().replace(/^\((.*)\)$/, "$1");
    return isStructured(inner, context) ? [guessValue(inner, context, seen)] : [];
  }
  // Tuple: guess each position.
  if (text.startsWith("[") && text.endsWith("]")) {
    return splitTopLevel(text.slice(1, -1), ",")
      .filter((part) => part.trim())
      .map((part) => guessValue(part, context, seen));
  }
  // Inline object type.
  if (text.startsWith("{")) {
    const close = matchingBracket(text, 0);
    return fieldsToValue(parseTypeFields(text.slice(1, close)), context, seen);
  }
  // Record<K, V> and Map/Set have no fixed fields to show.
  if (/^(Record|Map|Partial|Required|Readonly)\s*</.test(text)) {
    const open = text.indexOf("<");
    const inner = text.slice(open + 1, matchingBracket(text, open));
    const args = splitTopLevel(inner, ",").map((part) => part.trim());
    if (text.startsWith("Record")) return {};
    if (args.length === 1) return guessValue(args[0], context, seen);
    return {};
  }
  if (/^Set\s*</.test(text)) return [];
  const bare = text.match(/^([A-Za-z_$][\w$]*)(?:<[\s\S]*>)?$/);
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
    if (declaration.aliasOf) return guessValue(declaration.aliasOf, context, nextSeen);
    const value: Record<string, unknown> = {};
    for (const parentName of declaration.extendsNames ?? []) {
      const parent = guessValue(parentName, context, nextSeen);
      if (parent && typeof parent === "object") Object.assign(value, parent);
    }
    Object.assign(value, fieldsToValue(declaration.fields ?? [], context, nextSeen));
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
): Record<string, unknown> {
  const value: Record<string, unknown> = {};
  for (const field of fields) {
    value[field.name] = guessValue(field.typeText, context, seen);
  }
  return value;
}

// True when a type deserves the structured JSON field instead of a
// plain scalar field: named types, inline objects, arrays of those.
export function isStructured(
  typeText: string,
  context?: ResolveContext,
): boolean {
  const text = typeText.trim().replace(/^readonly\s+/, "");
  if (/^typeof\s+[\w$.]+\.\$(?:inferSelect|inferInsert)$/.test(text)) return true;
  if (text.startsWith("{") || text.startsWith("[")) return true;
  if (/^(Record|Map|Partial|Required|Readonly)\s*</.test(text)) return true;
  if (text.endsWith("[]")) return isStructured(text.slice(0, -2), context);
  const arrayOf = text.match(/^(?:Array|ReadonlyArray|Promise)\s*</);
  if (arrayOf) {
    const open = text.indexOf("<");
    return isStructured(text.slice(open + 1, matchingBracket(text, open)), context);
  }
  const union = splitTopLevel(text, "|").map((part) => part.trim());
  if (union.length > 1) {
    const picked = union.find((part) => part !== "null" && part !== "undefined");
    return picked ? isStructured(picked, context) : false;
  }
  if (splitTopLevel(text, "&").length > 1) return true;
  const bare = text.match(/^([A-Za-z_$][\w$]*)(?:<[\s\S]*>)?$/);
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
  };
  const value = guessValue(typeText, context, new Set());
  const template = JSON.stringify(value, null, 2);
  const bare = typeText.trim().match(/^([A-Za-z_$][\w$]*)/);
  let note: string | undefined;
  if (context.unresolved.length > 0) {
    note = `Type ${[...new Set(context.unresolved)].join(", ")} not found in the workspace. Edit the JSON by hand.`;
  } else if (bare && context.tableNote) {
    note = `${bare[1]} from ${context.tableNote}`;
  } else if (bare) {
    const declaration = findDeclaration(bare[1], context);
    if (declaration) note = `${bare[1]} from ${declaration.file}`;
  }
  return { template, note };
}
