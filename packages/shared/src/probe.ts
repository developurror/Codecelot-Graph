// Probe: run one entry chain with mock inputs and record values per node.
// Execution happens in a vm context with no process, no fs, no network.
// Relative imports load from the provided files; other imports are stubbed
// and reported, so side effects are visible and contained.

import vm from "node:vm";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { GraphIndex, NodeRunResult, ProbeResult } from "./types.js";
import { scriptSourceOf, type SourceFile } from "./indexer.ts";
import { transformJsx } from "./jsx.ts";
import {
  consumeType, insideSpans, isGenericArgumentList, maskNonCode,
  matchingBracket, matchingOpenBracket, nonCodeSpans, parseClassHeader,
  skipQuotedAt, skipSpace, spanAt, splitTopLevel,
} from "./lex.ts";
import {
  collectTypeDeclarations, parseTypeFields,
  type TypeDeclaration,
} from "./mock.ts";
import { PROBE_BOOTSTRAP_SOURCE } from "./probeSandbox.ts";
import { isSecretName, redactSecrets } from "./redact.ts";

export { consumeType };

// Type declarations available for nested mock revival: a field
// typed Date/Set/Map/bigint inside a named interface revives to
// the real value, not the JSON string/array/object the form held.
export interface MockTypeContext {
  declarations?: Map<string, TypeDeclaration[]>;
  preferredFiles?: string[];
}

// Turn a typed mock value from the form into a real value.
export function parseMockValue(
  raw: string, typeText: string, depth = 0,
  context?: MockTypeContext,
): unknown {
  // Array<Array<Array<...>>> nested tens of thousands deep: stop
  // unwrapping and hand back the raw text instead of recursing
  // until the stack gives out.
  if (depth > 100) return raw.trim();
  // Absurd type text: bracket-matching it level by level is
  // quadratic. JSON-shaped input still parses; anything else is
  // the raw text, which is what the scalar fallthrough would do.
  if (typeText.length > 10000) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try { return JSON.parse(trimmed); } catch { return trimmed; }
    }
    const bare = trimmed.replace(/^['"]|['"]$/g, "");
    return /^Array\s*</.test(typeText.trim()) || typeText.trim().endsWith("[]")
      ? [bare] : bare;
  }
  const text = raw.trim();
  let type = typeText.trim().replace(/^readonly\s+/, "");
  if (type.startsWith("(") && matchingBracket(type, 0) === type.length - 1) {
    type = type.slice(1, -1).trim();
  }
  // Union: a literal member wins, then a member whose kind matches
  // the typed text (number, boolean, Date), then the first member
  // that is not null/undefined.
  const union = splitTopLevel(type, "|").map((part) => part.trim());
  if (union.length > 1) {
    if (text === "" && union.includes("undefined")) return undefined;
    if (text === "null" && union.includes("null")) return null;
    if (text === "undefined" && union.includes("undefined")) return undefined;
    const literal = union.find((part) =>
      part === `'${text}'` || part === `"${text}"` || part === text
      && /^-?\d+(\.\d+)?$/.test(part));
    if (literal && (literal.startsWith("'") || literal.startsWith('"'))) {
      return text;
    }
    if ((text === "true" || text === "false") && union.includes("boolean")) {
      return text === "true";
    }
    if (union.some((part) => ["number", "int", "float"].includes(part))
      && text !== "" && !Number.isNaN(Number(text.replace(/_/g, "")))) {
      return Number(text.replace(/_/g, ""));
    }
    const picked = union.find((part) => part !== "null" && part !== "undefined")
      ?? union[0];
    return parseMockValue(raw, picked, depth + 1, context);
  }
  // Promise<T> / Awaited<T> parse as T: the mock template unwraps
  // them, and awaiting a plain value behaves the same in the chain.
  const promise = type.match(/^(?:Promise|Awaited)\s*</);
  if (promise) {
    const open = type.indexOf("<");
    const inner = type.slice(open + 1, matchingBracket(type, open)).trim();
    return parseMockValue(raw, inner, depth + 1, context);
  }
  const single = text.replace(/^['"]|['"]$/g, "");
  if (type === "boolean") return single === "true";
  if (type === "Date") {
    const date = new Date(single);
    return Number.isNaN(date.getTime()) ? single : date;
  }
  if (type === "number" || type === "int" || type === "float") {
    if (single === "") return single;
    const value = Number(single.replace(/_/g, ""));
    return Number.isNaN(value) ? single : value;
  }
  if (type === "bigint") {
    try { return BigInt(single.replace(/n$/, "")); } catch { return single; }
  }
  // Map/Set revival: the form holds JSON, the code gets the
  // real collection it declared, elements revived toward the
  // element type (Set<Date>, Map<string, bigint>, ...).
  const collection = type.match(/^(Map|Set|ReadonlyMap|ReadonlySet)\s*</);
  if (collection) {
    const open = type.indexOf("<");
    const inner = type.slice(open + 1, matchingBracket(type, open));
    const args = splitTopLevel(inner, ",").map((part) => part.trim());
    const parsed = parseMockValue(raw, "unknown", depth + 1, context);
    return reviveCollection(parsed, collection[1], args, depth, context);
  }
  if (text.startsWith("[") || text.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      try {
        // Allow [red, teal] shorthand by quoting bare words.
        const jsonish = text.replace(/([\p{L}_$][\p{L}\p{N}_$]*)/gu, (word) =>
          ["true", "false", "null"].includes(word) ? word : `"${word}"`);
        parsed = JSON.parse(jsonish);
      } catch {
        return text;
      }
    }
    // Nested revival: { at: Date, tags: Set<string>, ... } fields
    // inside the JSON become real Dates/Sets/Maps/bigints.
    return reviveValue(parsed, type, depth + 1, context);
  }
  // A bare value for an array type means a one-element array,
  // so typing cat! into a string[] field probes with ["cat!"].
  if (type.endsWith("[]")) {
    return [parseMockValue(single, type.slice(0, -2), depth + 1, context)];
  }
  const arrayOf = type.match(/^(?:Array|ReadonlyArray)\s*</);
  if (arrayOf) {
    const open = type.indexOf("<");
    const inner = type.slice(open + 1, matchingBracket(type, open)).trim();
    return [parseMockValue(single, inner, depth + 1, context)];
  }
  return single;
}

function reviveCollection(
  parsed: unknown, kind: string, args: string[],
  depth: number, context?: MockTypeContext,
): unknown {
  if (kind.includes("Set")) {
    const items = Array.isArray(parsed) ? parsed : [parsed];
    return new Set(items.map((item) =>
      reviveValue(item, args[0] ?? "unknown", depth + 1, context)));
  }
  if (Array.isArray(parsed)) {
    return new Map(parsed.map((entry) => Array.isArray(entry)
      ? [reviveValue(entry[0], args[0] ?? "unknown", depth + 1, context),
         reviveValue(entry[1], args[1] ?? "unknown", depth + 1, context)]
      : [entry, undefined] as [unknown, unknown]));
  }
  if (parsed && typeof parsed === "object") {
    return new Map(Object.entries(parsed).map(([key, value]) =>
      [reviveValue(key, args[0] ?? "unknown", depth + 1, context),
       reviveValue(value, args[1] ?? "unknown", depth + 1, context)]));
  }
  return new Map();
}

// Revive one JSON value toward its declared type, recursively:
// Date strings, bigint text, Set/Map collections, arrays, tuples,
// inline object fields, and named interface/type-alias fields.
function reviveValue(
  value: unknown, typeText: string, depth = 0,
  context?: MockTypeContext,
): unknown {
  if (depth > 100) return value;
  let type = typeText.trim().replace(/^readonly\s+/, "");
  if (type.startsWith("(") && matchingBracket(type, 0) === type.length - 1) {
    type = type.slice(1, -1).trim();
  }
  if (value === null || value === undefined) return value;
  const union = splitTopLevel(type, "|").map((part) => part.trim());
  if (union.length > 1) {
    const picked = union.find((part) => part !== "null" && part !== "undefined")
      ?? union[0];
    return reviveValue(value, picked, depth + 1, context);
  }
  const intersection = splitTopLevel(type, "&").map((part) => part.trim());
  if (intersection.length > 1) {
    let revived: unknown = value;
    for (const part of intersection) {
      revived = reviveValue(revived, part, depth + 1, context);
    }
    return revived;
  }
  const promise = type.match(/^(?:Promise|Awaited)\s*</);
  if (promise) {
    const open = type.indexOf("<");
    const inner = type.slice(open + 1, matchingBracket(type, open)).trim();
    return reviveValue(value, inner, depth + 1, context);
  }
  if (type === "Date") {
    if (value instanceof Date) return value;
    if (typeof value === "string" || typeof value === "number") {
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? value : date;
    }
    return value;
  }
  if (type === "bigint") {
    if (typeof value === "bigint") return value;
    if (typeof value === "string" || typeof value === "number") {
      try { return BigInt(String(value).replace(/n$/, "")); }
      catch { return value; }
    }
    return value;
  }
  if (type === "number" || type === "int" || type === "float") {
    if (typeof value === "string" && value !== ""
      && !Number.isNaN(Number(value))) return Number(value);
    return value;
  }
  if (type === "boolean") {
    if (value === "true") return true;
    if (value === "false") return false;
    return value;
  }
  const collection = type.match(/^(Map|Set|ReadonlyMap|ReadonlySet)\s*</);
  if (collection) {
    if (value instanceof Map || value instanceof Set) return value;
    const open = type.indexOf("<");
    const inner = type.slice(open + 1, matchingBracket(type, open));
    const args = splitTopLevel(inner, ",").map((part) => part.trim());
    return reviveCollection(value, collection[1], args, depth, context);
  }
  const arrayOf = type.match(/^(?:Array|ReadonlyArray)\s*</);
  if (arrayOf) {
    const open = type.indexOf("<");
    const inner = type.slice(open + 1, matchingBracket(type, open)).trim();
    const items = Array.isArray(value) ? value : [value];
    return items.map((item) => reviveValue(item, inner, depth + 1, context));
  }
  if (type.endsWith("[]")) {
    const inner = type.slice(0, -2).trim();
    const items = Array.isArray(value) ? value : [value];
    return items.map((item) => reviveValue(item, inner, depth + 1, context));
  }
  if (type.startsWith("[") && type.endsWith("]") && Array.isArray(value)) {
    const parts = splitTopLevel(type.slice(1, -1), ",")
      .map((part) => part.trim()).filter(Boolean);
    return value.map((item, index) => {
      const part = parts[Math.min(index, parts.length - 1)] ?? "unknown";
      const elementType = part.replace(/^\.\.\./, "").replace(/\?$/, "");
      return reviveValue(item, elementType, depth + 1, context);
    });
  }
  const utility = type.match(
    /^(Record|Partial|Required|Readonly|Pick|Omit|NonNullable)\s*</);
  if (utility) {
    const open = type.indexOf("<");
    const inner = type.slice(open + 1, matchingBracket(type, open));
    const args = splitTopLevel(inner, ",").map((part) => part.trim());
    if (utility[1] === "Record") {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return value;
      }
      const result: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        Object.defineProperty(result, key, {
          value: reviveValue(entry, args[1] ?? "unknown", depth + 1, context),
          enumerable: true, writable: true, configurable: true,
        });
      }
      return result;
    }
    return reviveValue(value, args[0] ?? "unknown", depth + 1, context);
  }
  if (type.startsWith("{")
    && matchingBracket(type, 0) === type.length - 1) {
    return reviveFields(
      value, parseTypeFields(type.slice(1, -1)), depth, context);
  }
  const bare = type.match(/^([\p{L}_$][\p{L}\p{N}_$]*)(?:<([\s\S]*)>)?$/u);
  if (bare && context?.declarations) {
    const candidates = context.declarations.get(bare[1]) ?? [];
    const declaration = (context.preferredFiles ?? [])
      .map((file) => candidates.find((candidate) => candidate.file === file))
      .find(Boolean) ?? candidates[0];
    if (declaration) {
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
      const nestedContext: MockTypeContext = {
        declarations: context.declarations,
        preferredFiles: [declaration.file,
          ...(context.preferredFiles ?? [])],
      };
      if (declaration.aliasOf) {
        return reviveValue(
          value, substitute(declaration.aliasOf), depth + 1, nestedContext);
      }
      let revived: unknown = value;
      for (const parentName of declaration.extendsNames ?? []) {
        revived = reviveValue(
          revived, substitute(parentName), depth + 1, nestedContext);
      }
      const fields = (declaration.fields ?? []).map((field) => ({
        ...field, typeText: substitute(field.typeText),
      }));
      return reviveFields(revived, fields, depth, nestedContext);
    }
  }
  if (typeof value === "string"
    && ["string", "unknown", "any"].includes(type)) {
    return value;
  }
  return value;
}

// Revive the declared fields present in an object value; extra
// keys pass through untouched, missing keys are not invented.
function reviveFields(
  value: unknown,
  fields: Array<{ name: string; typeText: string }>,
  depth: number,
  context?: MockTypeContext,
): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || value instanceof Date || value instanceof Map
    || value instanceof Set) {
    return value;
  }
  const fieldTypes = new Map(fields.map((field) => [field.name, field.typeText]));
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const fieldType = fieldTypes.get(key);
    Object.defineProperty(result, key, {
      value: fieldType === undefined
        ? entry
        : reviveValue(entry, fieldType, depth + 1, context),
      enumerable: true, writable: true, configurable: true,
    });
  }
  return result;
}

// Short readable text for a value, capped so cards stay readable.
// Bounded before any stringify: huge arrays/objects/strings are
// sampled, never serialized whole, and hostile toString/toJSON/
// getters/proxies cannot throw or balloon the result. (A getter
// that loops forever is the worker's problem, not this function's.)
export function valueText(value: unknown): string {
  let text: string;
  try {
    text = boundedText(value, 0, new Set());
  } catch {
    text = "[unreadable value]";
  }
  const clean = redactSecrets(text);
  return clean.length > 120 ? `${clean.slice(0, 117)}...` : clean;
}

const VALUE_TEXT = { maxDepth: 4, maxItems: 20, maxString: 200 };

function boundedText(value: unknown, depth: number, seen: Set<unknown>): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "string") {
    const text = value as string;
    return depth === 0
      ? text.slice(0, VALUE_TEXT.maxString)
      : JSON.stringify(text.slice(0, VALUE_TEXT.maxString));
  }
  if (kind === "number" || kind === "boolean" || kind === "bigint") {
    return String(value);
  }
  if (kind === "symbol") return "[symbol]";
  if (kind === "function") {
    try {
      const name = (value as { name?: unknown }).name;
      return `[function ${typeof name === "string" && name ? name.slice(0, 60) : "anonymous"}]`;
    } catch {
      return "[function]";
    }
  }
  if (seen.has(value)) return '"[circular]"';
  if (depth >= VALUE_TEXT.maxDepth) return Array.isArray(value) ? "[...]" : "{...}";
  seen.add(value);
  try {
    const tag = Object.prototype.toString.call(value);
    if (tag === "[object Date]") {
      try {
        return JSON.stringify(
          (value as Date).toISOString());
      } catch { return '"[invalid date]"'; }
    }
    if (Array.isArray(value)) {
      let length = 0;
      try { length = value.length; } catch { return "[unreadable array]"; }
      const parts: string[] = [];
      const shown = Math.min(length, VALUE_TEXT.maxItems);
      for (let i = 0; i < shown; i++) {
        try { parts.push(boundedText(value[i], depth + 1, seen)); }
        catch { parts.push('"[throws]"'); }
      }
      if (length > shown) parts.push(`... ${length - shown} more`);
      return `[${parts.join(",")}]`;
    }
    if (tag === "[object Map]" || tag === "[object Set]") {
      const label = tag === "[object Map]" ? "Map" : "Set";
      const parts: string[] = [];
      try {
        for (const entry of value as Iterable<unknown>) {
          if (parts.length >= VALUE_TEXT.maxItems) { parts.push("..."); break; }
          parts.push(boundedText(entry, depth + 1, seen));
        }
        return `${label}(${(value as Map<unknown, unknown>).size})[${parts.join(",")}]`;
      } catch {
        return `${label}[unreadable]`;
      }
    }
    // Plain object: sample own enumerable keys without building a
    // key array for a million-key object, and never call toJSON.
    const parts: string[] = [];
    let sampled = 0;
    try {
      for (const key in value as Record<string, unknown>) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
        if (sampled >= VALUE_TEXT.maxItems) { parts.push("..."); break; }
        sampled++;
        let rendered: string;
        try {
          rendered = isSecretName(key)
            ? '"[redacted]"'
            : boundedText(
              (value as Record<string, unknown>)[key], depth + 1, seen);
        } catch {
          rendered = '"[throws]"';
        }
        parts.push(`${JSON.stringify(key.slice(0, 80))}:${rendered}`);
      }
    } catch {
      return "[unreadable object]";
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

// Error text that cannot throw: a thrown object with a hostile
// toString/message getter still reports something honest.
export function errorText(error: unknown): string {
  return redactSecrets(errorTextRaw(error));
}

function errorTextRaw(error: unknown): string {
  try {
    if (error instanceof Error
      || (error !== null && typeof error === "object"
        && "message" in error)) {
      // vm-realm errors fail instanceof; read message/name safely.
      const record = error as { message?: unknown; name?: unknown };
      const message = record.message;
      if (typeof message === "string" && message) {
        const name = record.name;
        return (typeof name === "string" && name && name !== "Error"
          ? `${name}: ${message}` : message).slice(0, 500);
      }
      const name = record.name;
      return typeof name === "string" && name ? name : "Error";
    }
    if (typeof error === "string") return error.slice(0, 500);
    return valueText(error);
  } catch {
    return "[unreadable error]";
  }
}

// Strip TypeScript types so vm can run the source.
// This is a small scanner, not regex character classes: type
// annotations are skipped with bracket matching, so forms like
// const x: Record<'a', number> = ..., const { a }: T = ...,
// let x!: T, db.select<T>(...), and x as { a: string } all strip
// cleanly. (The old regex left those annotations in place, and V8
// reported them as "Missing initializer in const declaration".)

// Replace pattern matches that start in code. Matches inside
// strings, comments, regexes, or template literal text are left
// untouched, so strip passes never corrupt literal content.
function guardedReplace(
  source: string,
  pattern: RegExp,
  replacer: (match: RegExpExecArray) => string,
): string {
  const spans = nonCodeSpans(source);
  let result = "";
  let last = 0;
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    if (insideSpans(spans, match.index)) continue;
    result += source.slice(last, match.index) + replacer(match);
    last = match.index + match[0].length;
    if (match[0].length === 0) pattern.lastIndex++;
  }
  return result + source.slice(last);
}

// Remove interface and type alias declarations (balanced bodies).
// Generic constraints may contain > and {, so the parameter list
// and heritage are skipped with bracket matching, not [^>]*.
function stripTypeDeclarations(source: string): string {
  let code = removeSpans(source,
    /(?:^|[\n;{}])[ \t]*(?:export\s+)?(?:declare\s+)?interface\s+[\p{L}_$][\p{L}\p{N}_$]*/gu,
    (text, match) => {
      let at = skipSpace(text, match.index + match[0].length);
      if (text[at] === "<") at = matchingBracket(text, at) + 1;
      // Heritage (extends A, B<T>) up to the body brace. A { inside
      // <...> is part of a constraint type, not the body.
      const masked = maskNonCode(text.slice(at));
      let angleDepth = 0;
      for (let i = 0; i < masked.length; i++) {
        if (masked.startsWith("=>", i)) { i++; continue; }
        if (masked[i] === "<") angleDepth++;
        else if (masked[i] === ">") angleDepth = Math.max(0, angleDepth - 1);
        else if (masked[i] === "{" && angleDepth === 0) {
          return matchingBracket(text, at + i) + 1;
        } else if (masked[i] === ";" && angleDepth === 0) break;
      }
      return match.index;
    });
  code = removeSpans(code,
    /(?:^|[\n;{}])[ \t]*(?:export\s+)?(?:declare\s+)?type\s+[\p{L}_$][\p{L}\p{N}_$]*/gu,
    (text, match) => {
      let at = skipSpace(text, match.index + match[0].length);
      if (text[at] === "<") at = skipSpace(text, matchingBracket(text, at) + 1);
      if (text[at] !== "=") return match.index;
      // Object and intersection aliases can span lines; consume the
      // type expression, then an optional semicolon.
      let i = consumeType(text, at + 1);
      i = skipSpace(text, i);
      if (text[i] === ";") i++;
      return i;
    });
  return code;
}

// Remove every span matched by pattern, extended by endOf(text, match).
// The leading newline in patterns is kept so line numbers roughly hold.
function removeSpans(
  source: string,
  pattern: RegExp,
  endOf: (text: string, match: RegExpExecArray) => number,
): string {
  const spans = nonCodeSpans(source);
  let result = "";
  let last = 0;
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    if (insideSpans(spans, match.index)) continue;
    const end = endOf(source, match);
    if (end <= match.index) continue;
    const keep = /^[\n;{}]/.test(match[0]) ? match[0][0] : "";
    result += source.slice(last, match.index) + keep;
    last = end;
    pattern.lastIndex = end;
  }
  return result + source.slice(last);
}

// Replace every span matched by pattern; fn returns the span end
// and the replacement text.
function replaceSpans(
  source: string,
  pattern: RegExp,
  fn: (text: string, match: RegExpExecArray) =>
    { end: number; replacement: string } | null,
): string {
  const spans = nonCodeSpans(source);
  let result = "";
  let last = 0;
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    if (insideSpans(spans, match.index)) continue;
    const outcome = fn(source, match);
    if (!outcome || outcome.end <= match.index) continue;
    result += source.slice(last, match.index) + outcome.replacement;
    last = outcome.end;
    pattern.lastIndex = outcome.end;
  }
  return result + source.slice(last);
}

// Remove annotations after variable bindings:
// const x: T = ..., const { a }: T = ..., let x!: T, let x: T;
function stripVariableAnnotations(source: string): string {
  const spans = nonCodeSpans(source);
  let result = "";
  const pattern = /\b(const|let|var)\s+/g;
  let match: RegExpExecArray | null;
  let last = 0;
  while ((match = pattern.exec(source)) !== null) {
    if (insideSpans(spans, match.index)) continue;
    let at = match.index + match[0].length;
    // One declaration can hold several declarators: let a: T, b: U;
    for (;;) {
      at = skipSpace(source, at);
      if (source[at] === "{" || source[at] === "[") {
        at = matchingBracket(source, at) + 1;
      } else {
        const ident = source.slice(at).match(/^[\p{L}_$][\p{L}\p{N}_$]*/u);
        if (!ident) break;
        at += ident[0].length;
      }
      at = skipSpace(source, at);
      if (source[at] === "!" && source[at + 1] !== "=") at++; // definite assignment
      at = skipSpace(source, at);
      if (source[at] === ":") {
        const typeEnd = consumeType(source, at + 1);
        if (typeEnd > at + 1) {
          result += source.slice(last, at);
          last = typeEnd;
          at = typeEnd;
        }
      }
      // Skip the initializer to find a possible next declarator.
      at = skipSpace(source, at);
      if (source[at] === ",") {
        at++;
        continue;
      }
      if (source[at] !== "=" || source[at + 1] === "=" || source[at + 1] === ">") break;
      at = skipInitializer(source, at + 1, spans);
      at = skipSpace(source, at);
      if (source[at] !== ",") break;
      at++;
    }
    // Do not jump pattern.lastIndex past the initializer: const
    // declarations inside an arrow-function initializer still need
    // their annotations stripped, and their colons come after this
    // declaration's colon, so result building stays in order.
  }
  return result + source.slice(last);
}

// Skip an initializer expression up to a top-level , or ; or the
// closing bracket of an enclosing for-loop header.
function skipInitializer(
  text: string, i: number, spans: ReturnType<typeof nonCodeSpans>,
): number {
  let depth = 0;
  while (i < text.length) {
    const ch = text[i];
    // Non-code first: an apostrophe inside a comment is not a
    // string start, and braces in comments/regexes never count.
    const span = spanAt(spans, i);
    if (span) {
      i = (ch === "'" || ch === '"' || ch === "`") && span.start === i
        ? skipQuotedAt(text, i)
        : span.end;
      continue;
    }
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) {
      if (depth === 0) return i;
      depth--;
    } else if (depth === 0 && (ch === "," || ch === ";")) {
      return i;
    }
    i++;
  }
  return i;
}

// Bracket stack top before every position, from masked text so
// brackets in strings/comments/regexes never count. Used to tell
// parameter lists apart from object literals: f({ a: 1 }) is not
// annotated. Computed once per pass, not once per candidate.
function bracketStackTops(text: string): string[] {
  const masked = maskNonCode(text);
  const tops = new Array<string>(masked.length).fill("");
  const stack: string[] = [];
  for (let i = 0; i < masked.length; i++) {
    tops[i] = stack[stack.length - 1] ?? "";
    const ch = masked[i];
    if ("([{".includes(ch)) stack.push(ch);
    else if (")]}".includes(ch)) stack.pop();
  }
  return tops;
}

// Remove parameter annotations: (post: DbPost, count?: number = 1)
// and parameter properties: constructor(private db: Db).
function stripParameterAnnotations(rawSource: string): string {
  // The this parameter is type-only: (this: Foo, x) becomes (x).
  const source = replaceSpans(rawSource, /\(\s*this\s*:/g,
    (text, match) => {
      const colon = match.index + match[0].length - 1;
      let end = skipSpace(text, consumeType(text, colon + 1));
      if (text[end] === ",") end = skipSpace(text, end + 1);
      return { end, replacement: "(" };
    });
  const spans = nonCodeSpans(source);
  const tops = bracketStackTops(source);
  let result = "";
  let last = 0;
  const pattern = /([(,]\s*(?:\.\.\.\s*)?(?:(?:private|public|protected|readonly|override)\s+)*[\p{L}_$][\p{L}\p{N}_$]*)\??\s*:/gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    if (insideSpans(spans, match.index)) continue;
    const colon = match.index + match[0].length - 1;
    // Inside { } or [ ] this colon belongs to an object entry or a
    // destructuring rename, not a parameter annotation.
    if (tops[colon] !== "(") continue;
    const typeEnd = consumeType(source, colon + 1);
    if (typeEnd <= colon + 1) continue;
    // The token after the type must end a parameter.
    const after = skipSpace(source, typeEnd);
    if (!",)=".includes(source[after] ?? "")) continue;
    const paramName = match[1].match(/([\p{L}_$][\p{L}\p{N}_$]*)$/u)?.[1];
    if (paramName === "this") {
      // The this parameter is type-only: drop it and its comma.
      let end = after;
      if (source[end] === ",") end = skipSpace(source, end + 1);
      result += source.slice(last, match.index) + match[1][0];
      last = end;
      pattern.lastIndex = end;
      continue;
    }
    const keep = match[1].replace(
      /\b(?:private|public|protected|readonly|override)\s+/g, "");
    result += source.slice(last, match.index) + keep;
    last = typeEnd;
    pattern.lastIndex = typeEnd;
  }
  result += source.slice(last);
  // Destructured parameters: ({ id, title }: DbPost), ([a, b]: Pair).
  // The colon sits after the closing bracket of the pattern.
  let destructured = "";
  let copied = 0;
  const resultSpans = nonCodeSpans(result);
  const resultTops = bracketStackTops(result);
  const destructurePattern = /([(,]\s*)(\{|\[)/g;
  while ((match = destructurePattern.exec(result)) !== null) {
    if (insideSpans(resultSpans, match.index)) continue;
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(result, open);
    let colon = skipSpace(result, close + 1);
    if (result[colon] === "?") colon = skipSpace(result, colon + 1);
    if (result[colon] !== ":") continue;
    if (resultTops[colon] !== "(") continue;
    const typeEnd = consumeType(result, colon + 1);
    if (typeEnd <= colon + 1) continue;
    const after = skipSpace(result, typeEnd);
    if (!",)=".includes(result[after] ?? "")) continue;
    destructured += result.slice(copied, close + 1);
    copied = typeEnd;
    destructurePattern.lastIndex = typeEnd;
  }
  return destructured + result.slice(copied);
}

// Remove return type annotations: function f(): T {, () : T =>,
// method(): asserts x is T {, and overload signatures ending in ;
// Only when the ) closes a parameter list. A ternary else branch
// (cond ? f() : g;) has a call before the colon, not parameters,
// and must survive untouched.
function stripReturnAnnotations(source: string): string {
  const spans = nonCodeSpans(source);
  const masked = maskNonCode(source);
  let result = "";
  let last = 0;
  const pattern = /\)\s*:/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    if (insideSpans(spans, match.index)) continue;
    const colon = match.index + match[0].length - 1;
    const typeEnd = consumeType(source, colon + 1);
    if (typeEnd <= colon + 1) continue;
    const after = skipSpace(source, typeEnd);
    const follows = source[after];
    const arrowFollows = source.startsWith("=>", after);
    if (follows !== "{" && follows !== ";" && !arrowFollows) continue;
    if (!isParameterListClose(masked, match.index, arrowFollows)) continue;
    result += source.slice(last, match.index + 1);
    last = typeEnd;
    pattern.lastIndex = typeEnd;
  }
  return result + source.slice(last);
}

// True when the ) at closeParen closes a parameter list: an arrow
// function's params (annotation then =>, and no callee name before
// the paren), a function declaration, or a method definition.
// A call in a ternary (cond ? f() : g) fails every check.
function isParameterListClose(
  masked: string, closeParen: number, arrowFollows: boolean,
): boolean {
  const openParen = matchingOpenBracket(masked, closeParen);
  if (openParen === -1) return false;
  let before = openParen - 1;
  while (before >= 0 && /\s/.test(masked[before])) before--;
  const beforeChar = masked[before] ?? "";
  if (arrowFollows) {
    // Arrow params are not preceded by a callee: (x): T =>, while
    // f(): T => would be a call whose result is compared... the
    // colon there belongs to a ternary or a label, not a return.
    if (beforeChar === ">") return true;
    if (!/[A-Za-z0-9_$\])]/.test(beforeChar)) return true;
    // async (): T => { } — async is not a callee name here.
    return /\basync$/.test(masked.slice(Math.max(0, before - 6), before + 1));
  }
  // Method or function: name(params): T { — look at what precedes
  // the name (skipping generics <...> between name and params).
  let nameEnd = before;
  if (beforeChar === ">") {
    const genericOpen = matchingOpenBracket(masked, before);
    if (genericOpen === -1) return false;
    nameEnd = genericOpen - 1;
    while (nameEnd >= 0 && /\s/.test(masked[nameEnd])) nameEnd--;
  }
  const nameMatch = masked.slice(Math.max(0, nameEnd - 60), nameEnd + 1)
    .match(/([\p{L}_$][\p{L}\p{N}_$]*|#[\p{L}_$][\p{L}\p{N}_$]*)$/u);
  if (!nameMatch) {
    // Anonymous: export default function(): T {, get(): T handled
    // by name above; a bare (): T { is not valid code anyway.
    return /\bfunction\s*$/.test(masked.slice(Math.max(0, before - 12), before + 1));
  }
  const nameStart = nameEnd + 1 - nameMatch[1].length;
  let prev = nameStart - 1;
  while (prev >= 0 && /\s/.test(masked[prev])) prev--;
  const prevChar = masked[prev] ?? "";
  if (prevChar === "" || "{,;}".includes(prevChar)) return true;
  const prevWord = masked.slice(Math.max(0, prev - 30), prev + 1)
    .match(/([\p{L}_$][\p{L}\p{N}_$]*|\*)$/u)?.[1];
  return prevWord !== undefined && [
    "function", "async", "static", "get", "set", "public", "private",
    "protected", "abstract", "override", "export", "default", "*",
    "declare", "accessor",
  ].includes(prevWord);
}

// Remove "as T" / "satisfies T" casts with full type expressions.
function stripCasts(source: string): string {
  const spans = nonCodeSpans(source);
  let result = "";
  let last = 0;
  const pattern = /\b(as|satisfies)\s+/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    if (insideSpans(spans, match.index)) continue;
    const before = source.slice(Math.max(0, match.index - 24), match.index);
    // obj.as, const as = ... are identifiers, not casts.
    if (/\.\s*$/.test(before) || /\b(?:const|let|var|function|class)\s+$/.test(before)) {
      continue;
    }
    const typeStart = match.index + match[0].length;
    const typeEnd = consumeType(source, typeStart);
    if (typeEnd <= typeStart) continue;
    result += source.slice(last, match.index).replace(/\s+$/, "");
    last = typeEnd;
    pattern.lastIndex = typeEnd;
  }
  return result + source.slice(last);
}

// Remove generic type arguments on calls and declarations:
// db.select<T>(...), function foo<T>(...), new Map<K, V>().
function stripGenericArguments(source: string): string {
  const spans = nonCodeSpans(source);
  let result = "";
  let last = 0;
  const pattern = /([\p{L}_$][\p{L}\p{N}_$]*)\s*</gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    if (insideSpans(spans, match.index)) continue;
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(source, open);
    const after = skipSpace(source, close + 1);
    const inner = source.slice(open + 1, close);
    // Only when a call, template tag, or parameter list follows, and
    // the inside reads as types rather than a comparison chain.
    // Class heritage counts too: class X extends Base<T> { ... }
    const heritage = /\bextends\s+$/.test(
      source.slice(Math.max(0, match.index - 16), match.index));
    const callFollows = source[after] === "(" || source[after] === "`"
      || (heritage && (source[after] === "{" || /^implements\b/.test(source.slice(after))));
    // Operators inside nested { ... } object types are type
    // syntax (nested: { count?: number }), not a comparison chain.
    const typeLike = isGenericArgumentList(inner);
    if (!callFollows || !typeLike) continue;
    result += source.slice(last, match.index) + match[1];
    last = close + 1;
    pattern.lastIndex = close + 1;
  }
  result += source.slice(last);
  // Generic arrow functions: const f = <T,>(x: T) => x and
  // <T extends { id?: string }>(x: T) => x. A < in expression
  // position whose matching > is followed by a parameter list.
  const arrowSpans = nonCodeSpans(result);
  const arrowMasked = maskNonCode(result);
  let arrowResult = "";
  let arrowLast = 0;
  for (let i = 0; i < arrowMasked.length; i++) {
    if (arrowMasked[i] !== "<" || insideSpans(arrowSpans, i)) continue;
    let prev = i - 1;
    while (prev >= 0 && /\s/.test(arrowMasked[prev])) prev--;
    const prevChar = arrowMasked[prev] ?? "";
    const prevWord = arrowMasked.slice(Math.max(0, prev - 12), prev + 1)
      .match(/([\p{L}_$][\p{L}\p{N}_$]*)$/u)?.[1];
    if (!"=(,:[?".includes(prevChar)
      && prevWord !== "return" && prevWord !== "async") continue;
    const close = matchingBracket(result, i);
    if (arrowMasked[skipSpace(arrowMasked, close + 1)] !== "(") continue;
    const inner = result.slice(i + 1, close);
    if (!isGenericArgumentList(inner) && !/\bextends\b/.test(inner)) {
      continue;
    }
    arrowResult += result.slice(arrowLast, i);
    arrowLast = close + 1;
    i = close;
  }
  return arrowResult + result.slice(arrowLast);
}

// Remove typed field annotations inside class bodies:
// class Repo { db: Db; count: number = 0; #cache: Map<K, V>; }
// Abstract method signatures and index signatures go entirely.
function stripClassFields(source: string): string {
  const spans = nonCodeSpans(source);
  const masked = maskNonCode(source);
  const edits: Array<{ start: number; end: number }> = [];
  const classPattern = /\bclass\b/g;
  let match: RegExpExecArray | null;
  while ((match = classPattern.exec(masked)) !== null) {
    if (insideSpans(spans, match.index)) continue;
    let prev = match.index - 1;
    while (prev >= 0 && /\s/.test(masked[prev])) prev--;
    if (masked[prev] === ".") continue; // obj.class
    // Header parsing knows generic constraints, anonymous
    // classes, and extends expressions: class Repo<T extends
    // { id: string }> extends Base<T>, class extends mixin({}).
    const header = parseClassHeader(masked, match.index);
    const open = header.bodyBrace;
    if (open === -1) continue;
    const afterKeyword = skipSpace(masked, match.index + "class".length);
    if (!header.name && masked[afterKeyword] !== "<"
      && masked[afterKeyword] !== "{"
      && !/^(?:extends|implements)\b/.test(masked.slice(afterKeyword))) {
      continue;
    }
    const close = matchingBracket(source, open);
    // Walk members at depth 1 of the class body.
    let i = open + 1;
    while (i < close) {
      i = skipSpace(source, i);
      if (i >= close) break;
      const memberStart = i;
      // Decorators and modifiers, in any order. Decorators are
      // removed by stripDecorators before this pass in stripTypes,
      // but skipping them here keeps the walk correct regardless.
      let isAbstract = false;
      for (;;) {
        i = skipSpace(source, i);
        if (source[i] === "@") {
          i = skipSpace(source, i + 1);
          const decorator = source.slice(i).match(
            /^[\p{L}_$][\p{L}\p{N}_$]*(?:\s*\.\s*[\p{L}_$][\p{L}\p{N}_$]*)*/u);
          if (!decorator) break;
          i += decorator[0].length;
          i = skipSpace(source, i);
          if (source[i] === "<") {
            const genericClose = matchingBracket(source, i);
            if (source[skipSpace(source, genericClose + 1)] === "(") {
              i = skipSpace(source, genericClose + 1);
            }
          }
          if (source[i] === "(") i = matchingBracket(source, i) + 1;
          continue;
        }
        const modifier = source.slice(i).match(
          /^(private|public|protected|readonly|abstract|override|static|accessor|async|declare|get|set)\s+/);
        if (!modifier) break;
        // get/set/async/static can be member names: get() {}
        const afterModifier = skipSpace(source, i + modifier[0].length);
        if (!/[\p{L}_$#'"\[]/u.test(source[afterModifier] ?? "")) break;
        if (modifier[1] === "abstract" || modifier[1] === "declare") {
          isAbstract = true;
        }
        i += modifier[0].length;
      }
      if (source[i] === "*") i = skipSpace(source, i + 1);
      // Index signature: [key: string]: T;
      if (source[i] === "[") {
        const bracketClose = matchingBracket(source, i);
        const colon = skipSpace(source, bracketClose + 1);
        if (source[colon] === ":") {
          const typeEnd = consumeType(source, colon + 1);
          const after = skipSpace(source, typeEnd);
          edits.push({ start: memberStart, end: source[after] === ";" ? after + 1 : typeEnd });
          i = after + 1;
          continue;
        }
      }
      const name = source.slice(i).match(
        /^(#[\p{L}_$][\p{L}\p{N}_$]*|[\p{L}_$][\p{L}\p{N}_$]*|'[^']+'|"[^"]+")/u);
      if (!name) {
        i = skipClassMember(source, i, close, spans);
        if (i <= memberStart) i = memberStart + 1;
        continue;
      }
      i += name[0].length;
      // Generic method: name<T>(...)
      const genericAt = skipSpace(source, i);
      if (source[genericAt] === "<") {
        const genericClose = matchingBracket(source, genericAt);
        if (source[skipSpace(source, genericClose + 1)] === "(") {
          edits.push({ start: genericAt, end: genericClose + 1 });
          i = genericClose + 1;
        }
      }
      i = skipSpace(source, i);
      if (source[i] === "?" || source[i] === "!") i++;
      i = skipSpace(source, i);
      if (source[i] === ":") {
        const typeEnd = consumeType(source, i + 1);
        if (typeEnd > i + 1) {
          edits.push({ start: i, end: typeEnd });
          i = typeEnd;
        }
      }
      // Overload signature: name(params): T; with no body. The
      // implementation below it carries the real code.
      if (source[i] === "(") {
        const paramsClose = matchingBracket(source, i);
        let afterParams = skipSpace(source, paramsClose + 1);
        if (source[afterParams] === ":") {
          afterParams = skipSpace(source, consumeType(source, afterParams + 1));
        }
        if (source[afterParams] === ";") {
          edits.push({ start: memberStart, end: afterParams + 1 });
          i = afterParams + 1;
          continue;
        }
      }
      // Skip the rest of the member: initializer, method body, or ;
      i = skipClassMember(source, i, close, spans);
      if (isAbstract) {
        // Abstract/declare members have no body; drop the signature.
        edits.push({ start: memberStart, end: i });
      }
    }
    // Nested classes are found by continuing the scan inside.
    classPattern.lastIndex = open + 1;
  }
  let result = source;
  const sorted = edits
    .filter((edit, index) => edits.findIndex(
      (other) => other.start === edit.start && other.end === edit.end) === index)
    .sort((a, b) => b.start - a.start);
  for (const edit of sorted) {
    result = result.slice(0, edit.start) + result.slice(edit.end);
  }
  return result;
}

// Skip one class member from just after its name/annotation:
// returns the index just past its ; or its method body.
function skipClassMember(
  text: string, i: number, limit: number,
  spans: ReturnType<typeof nonCodeSpans>,
): number {
  let depth = 0;
  while (i < limit) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuotedAt(text, i);
      continue;
    }
    if (ch === "/") {
      const span = spanAt(spans, i);
      if (span && span.start === i) {
        i = span.end;
        continue;
      }
    }
    if ("([{".includes(ch)) {
      if (ch === "{" && depth === 0) {
        // Method body or object initializer; either way it ends
        // the member when followed by the next member or }.
        const close = matchingBracket(text, i);
        const after = skipSpace(text, close + 1);
        if (text[after] === ";" ) return after + 1;
        // An initializer can continue: = { ... }.method()
        if (text[after] === "." || text[after] === "(" || text[after] === "[") {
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

// Parameter properties: constructor(private db: Db, public name = "x")
 // assigns this.db = db in the body. Emit those assignments (after a
// leading super(...) call) before annotations are stripped.
function stripParameterProperties(source: string): string {
  const spans = nonCodeSpans(source);
  const masked = maskNonCode(source);
  const insertions: Array<{ at: number; text: string }> = [];
  const pattern = /\bconstructor\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(masked)) !== null) {
    if (insideSpans(spans, match.index)) continue;
    const openParen = match.index + match[0].length - 1;
    const closeParen = matchingBracket(source, openParen);
    const paramText = source.slice(openParen + 1, closeParen);
    const properties: string[] = [];
    for (const part of splitTopLevel(paramText, ",")) {
      const property = part.trim().match(
        /^(?:(?:private|public|protected|readonly|override)\s+)+([\p{L}_$][\p{L}\p{N}_$]*)/u);
      if (property) properties.push(property[1]);
    }
    if (properties.length === 0) continue;
    const bodyAt = skipSpace(masked, closeParen + 1);
    if (masked[bodyAt] !== "{") continue; // overload signature
    let insertAt = bodyAt + 1;
    const superMatch = masked.slice(insertAt).match(/^\s*super\s*\(/);
    if (superMatch) {
      const superOpen = insertAt + superMatch[0].length - 1;
      const superClose = matchingBracket(source, superOpen);
      insertAt = skipSpace(masked, superClose + 1);
      if (masked[insertAt] === ";") insertAt++;
    }
    insertions.push({
      at: insertAt,
      text: properties.map((name) => ` this.${name} = ${name};`).join(""),
    });
  }
  let result = source;
  for (const insertion of insertions.sort((a, b) => b.at - a.at)) {
    result = result.slice(0, insertion.at) + insertion.text
      + result.slice(insertion.at);
  }
  return result;
}


// Remove decorators: @log, @log(), @ns.dec(arg) before a class,
// member, or parameter. The sandbox has no decorator semantics;
// the member itself is what the probe runs.
function stripDecorators(source: string): string {
  const spans = nonCodeSpans(source);
  const masked = maskNonCode(source);
  let result = "";
  let last = 0;
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] !== "@" || insideSpans(spans, i)) continue;
    let prev = i - 1;
    while (prev >= 0 && /\s/.test(masked[prev])) prev--;
    const prevChar = masked[prev] ?? "";
    const prevWord = masked.slice(Math.max(0, prev - 16), prev + 1)
      .match(/([\p{L}_$][\p{L}\p{N}_$]*)$/u)?.[1];
    if (prevChar !== "" && !"{;},([".includes(prevChar)
      && prevWord !== "export" && prevWord !== "default"
      && prevWord !== "abstract") continue;
    let at = skipSpace(masked, i + 1);
    const decorator = masked.slice(at).match(
      /^[\p{L}_$][\p{L}\p{N}_$]*(?:\s*\.\s*[\p{L}_$][\p{L}\p{N}_$]*)*/u);
    if (!decorator) continue;
    at += decorator[0].length;
    at = skipSpace(masked, at);
    if (masked[at] === "<") {
      const genericClose = matchingBracket(source, at);
      if (masked[skipSpace(masked, genericClose + 1)] === "(") {
        at = skipSpace(masked, genericClose + 1);
      }
    }
    if (masked[at] === "(") at = matchingBracket(source, at) + 1;
    // What follows must be a class, member, or parameter start.
    const next = skipSpace(masked, at);
    if (!/[\p{L}_$#@]/u.test(masked[next] ?? "")) continue;
    result += source.slice(last, i);
    last = at;
    i = at - 1;
  }
  return result + source.slice(last);
}

// Remove class generic parameters, including object and function
// constraints: class Repo<T extends { id: string }> and
// class Repo<T extends (x: string) => void>, named or anonymous.
function stripClassGenerics(source: string): string {
  const spans = nonCodeSpans(source);
  const masked = maskNonCode(source);
  const edits: Array<{ start: number; end: number }> = [];
  const classPattern = /\bclass\b/g;
  let match: RegExpExecArray | null;
  while ((match = classPattern.exec(masked)) !== null) {
    if (insideSpans(spans, match.index)) continue;
    let prev = match.index - 1;
    while (prev >= 0 && /\s/.test(masked[prev])) prev--;
    if (masked[prev] === ".") continue;
    const header = parseClassHeader(masked, match.index);
    if (header.genericStart >= 0) {
      edits.push({ start: header.genericStart, end: header.genericEnd });
    }
  }
  let result = source;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    result = result.slice(0, edit.start) + result.slice(edit.end);
  }
  return result;
}

export function stripTypes(source: string): string {
  let code = source;
  code = guardedReplace(code, /^\s*import\s+type\s+[^;]+;/gm, () => "");
  code = guardedReplace(code,
    /^\s*export\s+type\s+\{[^}]+\}\s*(?:from\s+['"][^'"]+['"])?;?/gm,
    () => "");
  // declare statements carry no runtime code.
  const declareSpans = nonCodeSpans(code);
  code = removeSpans(code, /(?:^|[\n;{}])[ \t]*(?:export\s+)?declare\s+(?:const|let|var|function|class|module|namespace|global)\b/g,
    (text, match) => {
      let i = match.index + match[0].length;
      const spans = declareSpans;
      // A declare block ends at its balanced body or its semicolon.
      let depth = 0;
      while (i < text.length) {
        const ch = text[i];
        if (ch === "'" || ch === '"' || ch === "`") {
          i = skipQuotedAt(text, i);
          continue;
        }
        if (ch === "/") {
          const span = spanAt(spans, i);
          if (span && span.start === i) { i = span.end; continue; }
        }
        if (ch === "{" && depth === 0 && /module|namespace|global|class/.test(match[0])) {
          return matchingBracket(text, i) + 1;
        }
        if ("([{".includes(ch)) depth++;
        else if (")]}".includes(ch)) depth = Math.max(0, depth - 1);
        else if (ch === ";" && depth === 0) return i + 1;
        else if (ch === "\n" && depth === 0 && !/function|class/.test(match[0])) return i;
        i++;
      }
      return i;
    });
  code = stripTypeDeclarations(code);
  // Declare enums carry no runtime object.
  code = removeSpans(code,
    /(?:^|[\n;{}])[ \t]*(?:export\s+)?declare\s+enum\s+[\p{L}_$][\p{L}\p{N}_$]*\s*\{/gu,
    (text, match) => matchingBracket(text, match.index + match[0].length - 1) + 1);
  // Enums become plain objects with the numeric reverse mapping
  // TypeScript emits (Dir[0] === "Up"); string members get none.
  // Simple values keep the readable object form; expression
  // values (1 << 2, "a" + "b", references to earlier members)
  // build through a small IIFE so auto values after a computed
  // member still increment correctly, and the reverse mapping
  // follows the runtime type of each value.
  code = replaceSpans(
    code,
    /(^|[\n;{}])([ \t]*)(?:export\s+)?(?:const\s+)?enum\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*\{/gu,
    (text, match) => {
      const open = match.index + match[0].length - 1;
      const close = matchingBracket(text, open);
      const body = text.slice(open + 1, close);
      const members: Array<{ name: string; value?: string }> = [];
      for (const part of splitTopLevel(body, ",")) {
        const entry = part.trim().match(
          /^(?:'([^']+)'|"([^"]+)"|([\p{L}_$][\p{L}\p{N}_$]*))\s*(?:=\s*([\s\S]+))?$/u);
        if (entry) {
          members.push({
            name: entry[1] ?? entry[2] ?? entry[3],
            value: entry[4]?.trim(),
          });
        }
      }
      const lead = match[1] + match[2];
      const keyOf = (name: string) =>
        /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(name)
          ? name : JSON.stringify(name);
      const simple = members.every((member) =>
        member.value === undefined
        || /^('[^']*'|"[^"]*"|-?\d+(\.\d+)?)$/.test(member.value));
      if (simple) {
        const entries: string[] = [];
        const reverse: string[] = [];
        let nextValue = 0;
        for (const member of members) {
          if (member.value === undefined) {
            entries.push(`${keyOf(member.name)}: ${nextValue}`);
            reverse.push(
              `${JSON.stringify(String(nextValue))}: ${JSON.stringify(member.name)}`);
            nextValue++;
          } else {
            entries.push(`${keyOf(member.name)}: ${member.value}`);
            if (/^-?\d+(\.\d+)?$/.test(member.value)) {
              const numeric = Number(member.value);
              reverse.push(
                `${JSON.stringify(String(numeric))}: ${JSON.stringify(member.name)}`);
              nextValue = numeric + 1;
            }
          }
        }
        const all = [...entries, ...reverse];
        return {
          end: close + 1,
          replacement:
            `${lead}const ${match[3]} = { ${all.join(", ")} };`,
        };
      }
      const lines = members.map((member, index) => {
        const assign = member.value !== undefined
          ? (() => {
              // Earlier members are in scope as bare names.
              const value = member.value.replace(
                /\b([\p{L}_$][\p{L}\p{N}_$]*)\b/gu,
                (word) => members.slice(0, index)
                  .some((m) => m.name === word)
                  ? `__enum[${JSON.stringify(word)}]` : word);
              return `__enum[${JSON.stringify(member.name)}] = (${value});`;
            })()
          : index === 0
            ? `__enum[${JSON.stringify(member.name)}] = 0;`
            : `__enum[${JSON.stringify(member.name)}] = ` +
              `__enum[${JSON.stringify(members[index - 1].name)}] + 1;`;
        return `${assign} if (typeof __enum[${JSON.stringify(member.name)}] === "number") ` +
          `__enum[__enum[${JSON.stringify(member.name)}]] = ${JSON.stringify(member.name)};`;
      });
      return {
        end: close + 1,
        replacement: `${lead}const ${match[3]} = (() => { ` +
          `const __enum = {}; ${lines.join(" ")} return __enum; })();`,
      };
    });
  code = stripDecorators(code);
  code = stripParameterProperties(code);
  code = stripVariableAnnotations(code);
  code = stripParameterAnnotations(code);
  code = stripReturnAnnotations(code);
  // Overload signatures: function f(x); with the implementation
  // following. A declaration ending in ; has no body to run.
  code = replaceSpans(code,
    /\b(?:export\s+)?(?:async\s+)?function\s*\*?\s*[\p{L}_$][\p{L}\p{N}_$]*\s*(?:<[^<>]*>)?\s*\(/gu,
    (text, match) => {
      const openParen = match.index + match[0].length - 1;
      const closeParen = matchingBracket(text, openParen);
      const after = skipSpace(text, closeParen + 1);
      if (text[after] !== ";") return null;
      return { end: after + 1, replacement: "" };
    });
  code = stripCasts(code);
  code = stripGenericArguments(code);
  // Class heritage: class X<T extends { id: string }> extends Y
  // implements A, B { — generic constraints may hold => and { }.
  code = stripClassGenerics(code);
  code = guardedReplace(code, /\babstract\s+(?=class\b)/g, () => "");
  const implementsMasked = maskNonCode(code);
  code = removeSpans(code, /\bimplements\s+/g, (text, match) => {
    // Only in a class heritage, not a variable named implements:
    // the nearest preceding class keyword must own a body brace
    // after this implements clause.
    const maskedText = implementsMasked;
    const before = maskedText.slice(0, match.index);
    const classAt = before.lastIndexOf("class");
    if (classAt === -1
      || /[\p{L}\p{N}_$]/u.test(before[classAt - 1] ?? "")
      || !/^class\b/.test(before.slice(classAt, classAt + 6))) {
      return match.index;
    }
    const header = parseClassHeader(maskedText, classAt);
    if (header.bodyBrace <= match.index) return match.index;
    let i = match.index + match[0].length;
    for (;;) {
      i = consumeType(text, i);
      i = skipSpace(text, i);
      if (text[i] !== ",") return i;
      i++;
    }
  });
  // Modifiers with no runtime meaning.
  code = guardedReplace(code,
    /\b(?:private|public|protected|readonly|abstract|override|accessor)\s+(?=(?:(?:private|public|protected|readonly|abstract|override|accessor|async|static|get|set)\s+)*[A-Za-z_$#][\w$]*\s*[?!]?\s*[:=(])/g,
    () => "");
  code = stripClassFields(code);
  // Non-null assertions: x!.y, foo()!, x!;
  code = guardedReplace(code,
    /([\p{L}_$][\p{L}\p{N}_$]*|\)|\])!(?=[.\[(;,)\]}?:]|\s*$)/gmu,
    (match) => match[1]);
  // Angle-bracket casts in .ts files: const x = <Type>value;
  code = guardedReplace(code, /(=\s*)<[\p{L}_$][\w$<>\[\]|& ,.]*>/gu,
    (match) => match[1]);
  return code;
}

// One named binding from an import/export list: "a", "a as b", "type A".
// Returns [sourceName, localName], or null for type-only entries.
function parseBinding(part: string): [string, string] | null {
  const text = part.trim();
  if (!text || text.startsWith("type ")) return null;
  const match = text.match(/^([\p{L}_$][\p{L}\p{N}_$]*|'[^']+'|"[^"]+")(?:\s+as\s+([\p{L}_$][\p{L}\p{N}_$]*))?$/u);
  if (!match) return null;
  const sourceName = match[1].replace(/^['"]|['"]$/g, "");
  return [sourceName, match[2] ?? sourceName];
}


// Rewrite ESM import/export syntax to sandbox require/exports calls.
// Every import form is handled: default, named, namespace, mixed,
// side-effect, and re-exports. Export lines run after the module
// body and define getter-based exports, so import cycles see live
// bindings once the defining module finishes. Named imports use a
// lazy binding helper: the real value when the dependency already
// loaded, a forwarding proxy when a cycle means it has not yet.
export function transformModuleSyntax(
  source: string,
  path: string,
): { code: string; exportLines: string[]; importSources: string[] } {
  const exportLines: string[] = [];
  const importSources: string[] = [];
  let moduleCounter = 0;
  const requireCall = (from: string) => {
    importSources.push(from);
    return `__require(${JSON.stringify(from)}, ${JSON.stringify(path)})`;
  };

  let code = source;
  // Side-effect import: import "x";
  code = guardedReplace(code,
    /(^|\n|;)[ \t]*import\s+['"`]([^'"`]+)['"`](?:\s+(?:with|assert)\s*\{[^}]*\})?\s*;?/gm,
    (match) => `${match[1]}${requireCall(match[2])};`);
  // Imports with bindings, possibly multiline.
  code = guardedReplace(code,
    /(^|\n|;)[ \t]*import\s+([\s\S]*?)\s+from\s+['"`]([^'"`]+)['"`](?:\s+(?:with|assert)\s*\{[^}]*\})?\s*;?/gm,
    (match) => {
      const clause = match[2];
      const from = match[3];
      // Type-only imports load nothing. A lone "type" clause is a
      // default binding named type, which is valid and kept.
      if (/^type\s+(?:\{|\*|[\p{L}_$])/u.test(clause.trim())) return match[1];
      const moduleName = `__mod${moduleCounter++}`;
      const lines = [`const ${moduleName} = ${requireCall(from)};`];
      let rest = clause.trim();
      const namedMatch = rest.match(/\{([\s\S]*)\}/);
      if (namedMatch) {
        for (const part of namedMatch[1].split(",")) {
          const binding = parseBinding(part);
          if (binding) {
            lines.push(
              `const ${binding[1]} = __lazyBinding(${moduleName}, ` +
              `${JSON.stringify(binding[0])});`);
          }
        }
        rest = rest.replace(/\{[\s\S]*\}/, "").replace(/,\s*$/, "").trim();
      }
      const namespaceMatch = rest.match(/\*\s+as\s+([\p{L}_$][\p{L}\p{N}_$]*)/u);
      if (namespaceMatch) {
        lines.push(`const ${namespaceMatch[1]} = ${moduleName};`);
        rest = rest.replace(namespaceMatch[0], "").replace(/,\s*$/, "").trim();
      }
      const defaultMatch = rest.match(/^([\p{L}_$][\p{L}\p{N}_$]*)$/u);
      if (defaultMatch) {
        // Default binding falls back to the module itself (CommonJS shape).
        lines.push(
          `const ${defaultMatch[1]} = __lazyDefault(${moduleName});`);
      }
      return match[1] + lines.join("\n");
    });
  // Type-only re-exports load nothing.
  code = guardedReplace(code,
    /(^|\n|;)[ \t]*export\s+type\s+\{[^}]+\}\s*(?:from\s+['"][^'"]+['"])?;?/gm,
    (match) => match[1]);
  // Re-export everything: export * from "x"; / export * as ns from "x";
  code = guardedReplace(code,
    /(^|\n|;)[ \t]*export\s+\*(?:\s+as\s+([\p{L}_$][\p{L}\p{N}_$]*))?\s+from\s+['"`]([^'"`]+)['"`](?:\s+(?:with|assert)\s*\{[^}]*\})?\s*;?/gmu,
    (match) => match[1] + (match[2]
      ? `__exports.${match[2]} = ${requireCall(match[3])};`
      : `Object.assign(__exports, ${requireCall(match[3])});`));
  // Re-export named: export { a, b as c } from "x";
  code = guardedReplace(code,
    /(^|\n|;)[ \t]*export\s+\{([^}]+)\}\s+from\s+['"`]([^'"`]+)['"`](?:\s+(?:with|assert)\s*\{[^}]*\})?\s*;?/gm,
    (match) => {
      const moduleName = `__mod${moduleCounter++}`;
      const lines = [`const ${moduleName} = ${requireCall(match[3])};`];
      for (const part of match[2].split(",")) {
        const binding = parseBinding(part);
        if (binding) {
          lines.push(
            `__defineExport(__exports, ${JSON.stringify(binding[1])}, ` +
            `() => ${moduleName}.${binding[0]});`);
        }
      }
      return match[1] + lines.join("\n");
    });
  // Export list of local bindings: export { a, b as c };
  code = guardedReplace(code,
    /(^|\n|;)[ \t]*export\s+\{([^}]+)\}\s*;?/gm,
    (match) => {
      for (const part of match[2].split(",")) {
        const binding = parseBinding(part);
        if (binding) {
          exportLines.push(
            `__defineExport(__exports, ${JSON.stringify(binding[1])}, ` +
            `() => ${binding[0]});`);
        }
      }
      return match[1];
    });
  code = guardedReplace(code, /\bexport\s+default\s+/g,
    () => "__exports.default = ");
  // Exported declarations publish their binding after the body runs,
  // so importing modules see const/class values, not only functions.
  {
    const spans = nonCodeSpans(code);
    for (const match of code.matchAll(
      /(?:^|\n|;)[ \t]*export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|const|let|var|class)\s+([\p{L}_$][\p{L}\p{N}_$]*)/gmu)) {
      if (match.index !== undefined && insideSpans(spans, match.index)) continue;
      exportLines.push(
        `__defineExport(__exports, ${JSON.stringify(match[1])}, () => ${match[1]});`);
    }
  }
  code = guardedReplace(code,
    /\bexport\s+(?=(?:async\s+)?function|const|let|var|class|abstract\s+class)/g,
    () => "");
  // Dynamic import and import.meta, common in app entry files.
  code = guardedReplace(code, /\bimport\s*\(/g, () => "__dynamicImport(");
  code = guardedReplace(code, /\bimport\.meta\b/g,
    () => `({ url: ${JSON.stringify(`file:///probe-sandbox/${path}`)}, env: {} })`);
  // CommonJS relative requires preload like imports, so a module
  // that requires a sibling at top level sees it loaded.
  {
    const spans = nonCodeSpans(code);
    for (const match of code.matchAll(
      /\brequire\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g)) {
      if (match.index !== undefined && !insideSpans(spans, match.index)) {
        importSources.push(match[1]);
      }
    }
  }
  return { code, exportLines, importSources };
}

// Define an export as a live getter. A setter stores an override,
// which is how instrumentation replaces the exported function with
// its recording wrapper after the body runs.
export function defineExport(
  exportsObject: Record<string, unknown>,
  name: string,
  getter: () => unknown,
): void {
  let override: { value: unknown } | undefined;
  try {
    Object.defineProperty(exportsObject, name, {
      enumerable: true,
      configurable: true,
      get: () => override ? override.value : getter(),
      set: (value: unknown) => { override = { value }; },
    });
  } catch {
    // A non-configurable existing property keeps its value.
  }
}

// Lazy named-import binding. When the dependency already loaded,
// this is the real value. In an import cycle the export may not
// exist yet, so return a proxy that forwards calls, construction,
// and property access to whatever the export becomes.
export function lazyBinding(
  moduleObject: Record<string, unknown>,
  name: string,
): unknown {
  if (name in moduleObject && moduleObject[name] !== undefined) {
    return moduleObject[name];
  }
  const target = function lazy() {};
  const current = () => moduleObject[name];
  return new Proxy(target, {
    get: (_target, prop) => {
      const value = current() as Record<PropertyKey, unknown> | undefined;
      if (value === undefined || value === null) return undefined;
      const member = value[prop];
      return typeof member === "function" ? member.bind(value) : member;
    },
    set: (_target, prop, value) => {
      const currentValue = current() as Record<PropertyKey, unknown>;
      currentValue[prop] = value;
      return true;
    },
    has: (_target, prop) => {
      const value = current();
      return value !== null && typeof value === "object" && prop in value;
    },
    ownKeys: () => {
      const value = current();
      return value !== null && typeof value === "object"
        ? Reflect.ownKeys(value) : [];
    },
    getOwnPropertyDescriptor: (_target, prop) => {
      const value = current();
      if (value === null || typeof value !== "object") return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(value, prop);
      return descriptor ? { ...descriptor, configurable: true } : undefined;
    },
    apply: (_target, thisArg, args) => {
      const value = current();
      if (typeof value !== "function") {
        throw new TypeError(`${name} is not a function (import cycle?)`);
      }
      return Reflect.apply(value, thisArg, args);
    },
    construct: (_target, args) => {
      const value = current();
      if (typeof value !== "function") {
        throw new TypeError(`${name} is not a constructor (import cycle?)`);
      }
      return Reflect.construct(value, args) as object;
    },
  });
}

// Lazy default import: module.default, else the module itself.
export function lazyDefault(moduleObject: Record<string, unknown>): unknown {
  if ("default" in moduleObject && moduleObject.default !== undefined) {
    return moduleObject.default;
  }
  if (Object.keys(moduleObject).length > 0) {
    // CommonJS shape already loaded; the module is the default.
    return moduleObject;
  }
  return lazyBinding(moduleObject, "default");
}

// Inert stub for bare imports (drizzle-orm, better-sqlite3, node:fs...).
// Callable, constructible, and property access all return the stub, so
// top-level setup like new Database(...) or drizzle(client) loads fine.
// It is never thenable, so awaiting a stubbed call resolves immediately.
export function makeStub(): unknown {
  const target = function stub() {};
  const stub: unknown = new Proxy(target, {
    get: (_target, prop) => {
      if (prop === "then") return undefined;
      if (prop === Symbol.toPrimitive) return () => "";
      if (prop === Symbol.iterator) return () => [][Symbol.iterator]();
      if (prop === Symbol.asyncIterator) return () => ([] as unknown as AsyncIterable<unknown>)[Symbol.asyncIterator]();
      if (prop === Symbol.toStringTag) return "Stub";
      return stub;
    },
    apply: () => stub,
    construct: () => stub as object,
    has: () => true,
  });
  return stub;
}

interface ModuleRecord {
  exports: Record<string, unknown>;
}

// How long one probe entry call (and module load) may run before
// the sandbox reports a timeout instead of hanging the host.
export const PROBE_TIMEOUT_MS = 5000;

export interface ProbeOptions {
  timeoutMs?: number;
}

// Fire-and-forget async work inside probed code (a top-level
// main() nobody awaits) rejects outside every promise the probe
// itself holds. Without a handler that is an unhandled rejection
// in the extension host. While a probe runs (plus a short grace
// period after), those rejections are contained here.
let activeProbes = 0;
let rejectionHandler: ((reason: unknown) => void) | undefined;
let rejectionGraceTimer: ReturnType<typeof setTimeout> | undefined;
function containProbeRejections(): void {
  activeProbes++;
  if (rejectionGraceTimer) {
    clearTimeout(rejectionGraceTimer);
    rejectionGraceTimer = undefined;
  }
  if (!rejectionHandler) {
    rejectionHandler = () => {};
    process.on("unhandledRejection", rejectionHandler);
  }
}
function releaseProbeRejections(): void {
  activeProbes = Math.max(0, activeProbes - 1);
  if (activeProbes > 0 || !rejectionHandler) return;
  const handler = rejectionHandler;
  rejectionGraceTimer = setTimeout(() => {
    if (activeProbes === 0 && rejectionHandler === handler) {
      process.removeListener("unhandledRejection", handler);
      rejectionHandler = undefined;
    }
  }, 1000);
  rejectionGraceTimer.unref?.();
}

// Run the probe. files are workspace sources; entryNodeId picks the chain.
export async function runProbe(
  files: SourceFile[],
  index: GraphIndex,
  entryNodeId: string,
  rawInputs: Record<string, string>,
  options: ProbeOptions = {},
): Promise<ProbeResult> {
  containProbeRejections();
  try {
    return await runProbeInner(files, index, entryNodeId, rawInputs, options);
  } finally {
    releaseProbeRejections();
  }
}

async function runProbeInner(
  files: SourceFile[],
  index: GraphIndex,
  entryNodeId: string,
  rawInputs: Record<string, string>,
  options: ProbeOptions = {},
): Promise<ProbeResult> {
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const entry = index.nodes.find((node) => node.id === entryNodeId);
  if (!entry) return { entryNodeId, results: [], errorText: "Entry node not found in index." };
  if (entry.kind === "component" || entry.kind === "store") {
    const hint = `Probe one of the functions inside ${entry.range.file} instead.`;
    return { entryNodeId, results: [], errorText:
      `${entry.name} is a ${entry.kind} node, structure rather than a runnable chain. ${hint}` };
  }

  const entryNode = entry;
  const results = new Map<string, NodeRunResult>();
  // Per-call durations (capped) for an honest p95, not just totals.
  const durationSamples = new Map<string, number[]>();
  const resultsList = (): NodeRunResult[] => [...results.values()].map(
    (entry) => {
      const samples = durationSamples.get(entry.nodeId);
      if (!samples?.length) return entry;
      const sorted = [...samples].sort((a, b) => a - b);
      const at = Math.min(sorted.length - 1,
        Math.ceil(sorted.length * 0.95) - 1);
      return { ...entry, selfP95Millis: sorted[Math.max(0, at)] };
    });
  // Node lookup by file and name; duplicate names keep the first,
  // matching what registration can see from a bare binding name.
  const nodeByFileAndName = new Map<string, GraphIndex["nodes"][number]>();
  for (const node of index.nodes) {
    const key = `${node.range.file}\u0000${node.name}`;
    if (!nodeByFileAndName.has(key)) nodeByFileAndName.set(key, node);
  }
  const fileByPath = new Map(files.map((file) => [file.path, file]));
  // Named types for nested mock revival (interface fields typed
  // Date/Set/Map/bigint), entry file preferred on name clashes.
  const mockDeclarations = collectTypeDeclarations(
    files.map((file) => ({
      path: file.path,
      text: scriptSourceOf(file),
    })));
  const mockContextFor = (input: { mockNote?: string }): MockTypeContext => {
    const noteFile = input.mockNote?.match(/ from (.+)$/)?.[1];
    return {
      declarations: mockDeclarations,
      preferredFiles: [entry.range.file,
        ...(noteFile ? [noteFile] : [])],
    };
  };
  const moduleCache = new Map<string, ModuleRecord>();
  const loading = new Map<string, Promise<ModuleRecord>>();
  const stubbedImports: string[] = [];

  // Timers the probed code starts; cleared when the probe ends so
  // an interval in user code cannot keep the host alive. The vm
  // side only ever sees a primitive timer id.
  const liveTimers = new Map<number, ReturnType<typeof setTimeout>>();
  let nextTimerId = 1;
  // Once the probe ends (including by timeout), timers the chain
  // tries to schedule afterwards are inert, so an async loop that
  // lost the timeout race cannot keep rescheduling itself.
  let probeDone = false;

  // Route registrations captured while modules load, so a route
  // node can be probed with a mock req/res. Express-shaped apps
  // and routers record here; other frameworks keep the inert stub
  // and the route probe says so plainly.
  interface RegisteredRoute {
    method: string;
    path: string;
    handlers: Array<(...args: unknown[]) => unknown>;
    file: string;
  }
  const registeredRoutes: RegisteredRoute[] = [];

  // Instrumentation bookkeeping. The wrapper itself is a vm
  // function (created by the bootstrap); it reports start/ok/
  // error through the bridge with a primitive token.
  const instrumentStarts = new Map<
    number, { nodeId: string; started: number }>();
  let nextInstrumentToken = 1;
  function recordInstrument(
    nodeId: string, token: number,
    outcome: { value: unknown } | { error: unknown },
  ): void {
    const start = instrumentStarts.get(token);
    instrumentStarts.delete(token);
    const existing = results.get(nodeId) ?? {
      nodeId, status: "ok" as const, callCount: 0, selfMillis: 0,
    };
    existing.callCount++;
    results.set(nodeId, existing);
    const millis = start ? performance.now() - start.started : 0;
    existing.selfMillis += millis;
    const samples = durationSamples.get(nodeId) ?? [];
    if (samples.length < 200) samples.push(millis);
    durationSamples.set(nodeId, samples);
    if ("error" in outcome) {
      existing.status = "error";
      existing.errorText = errorText(outcome.error);
    } else {
      existing.status = "ok";
      existing.valueText = valueText(outcome.value);
    }
  }

  // The host bridge: captured by bootstrap closures inside the
  // vm realm, never installed as a reachable global. Every
  // method returns primitives or vm-realm objects only; the
  // bootstrap converts any host error to a vm Error.
  const bridge = {
    platform: process.platform,
    now: (): number => performance.now(),
    noteStubbed: (name: string): void => {
      if (!stubbedImports.includes(name)) stubbedImports.push(name);
    },
    setTimer: (
      callback: (...args: unknown[]) => void,
      millis: number,
      args: unknown[],
      repeat: boolean,
    ): number => {
      const id = nextTimerId++;
      const fire = () => {
        if (!repeat) liveTimers.delete(id);
        if (probeDone) return;
        try {
          callback(...args);
        } catch {
          // A throwing timer callback has no caller to report
          // to; the probe result/timeout stays honest.
        }
      };
      const timer = repeat
        ? setInterval(fire, millis)
        : setTimeout(fire, millis);
      liveTimers.set(id, timer);
      return id;
    },
    clearTimer: (id: number): void => {
      const timer = liveTimers.get(id);
      if (timer) {
        clearTimeout(timer);
        clearInterval(timer);
        liveTimers.delete(id);
      }
    },
    instrumentStart: (nodeId: string): number => {
      const token = nextInstrumentToken++;
      instrumentStarts.set(token, { nodeId, started: performance.now() });
      return token;
    },
    instrumentOk: (nodeId: string, token: number, value: unknown): void => {
      recordInstrument(nodeId, token, { value });
    },
    instrumentError: (
      nodeId: string, token: number, error: unknown,
    ): void => {
      recordInstrument(nodeId, token, { error });
    },
    requireFrom: (source: string, fromPath: string): unknown =>
      requireFrom(source, fromPath),
    dynamicImport: async (
      source: string, fromPath: string,
    ): Promise<unknown> => {
      if (typeof source === "string" && source.startsWith(".")) {
        const target = resolveRelative(source, fromPath);
        if (target) {
          return (await loadModule(
            target, new Set([fromPath]))).exports;
        }
      }
      stubbedImports.push(String(source));
      return sandboxApi.makeStub();
    },
    register: (path: string, name: string, value: unknown): void => {
      registerBinding(path, name, value);
    },
    recordRoute: (
      file: string, method: string, path: string,
      handlers: Array<(...args: unknown[]) => unknown>,
    ): void => {
      registeredRoutes.push({ method, path, handlers, file });
    },
    parseUrl: (url: string, base: string): string | null => {
      try {
        const parsed = base ? new URL(url, base) : new URL(url);
        return JSON.stringify({
          href: parsed.href, protocol: parsed.protocol,
          username: parsed.username, password: parsed.password,
          host: parsed.host, hostname: parsed.hostname,
          port: parsed.port, pathname: parsed.pathname,
          search: parsed.search, hash: parsed.hash,
          origin: parsed.origin,
        });
      } catch {
        return null;
      }
    },
    randomUUID: (): string => randomUUID(),
    randomHex: (count: number): string =>
      randomBytes(Math.max(0, Math.min(65536, count))).toString("hex"),
    digestHex: async (
      algorithm: string, hex: string,
    ): Promise<string> => {
      const name = algorithm.replace(/-/g, "").toLowerCase();
      return createHash(name)
        .update(Buffer.from(hex, "hex")).digest("hex");
    },
  };

  // One shared sandbox context for every module, so globals set
  // by one module are visible to the others, as in a real
  // program. The sandbox object has a null prototype: with a
  // host object prototype, globalThis.constructor would be the
  // host Object and its Function would reach host process.
  // The bridge rides in as a temporary global, the bootstrap
  // captures it in closures and installs vm-realm globals, and
  // the temporary is deleted before any probed code runs.
  interface SandboxApi {
    makeObject: () => Record<string, unknown>;
    makeArray: (items: unknown[]) => unknown[];
    cloneValue: (value: unknown) => unknown;
    wrapInstrument: (
      nodeId: string, fn: (...args: unknown[]) => unknown,
    ) => (...args: unknown[]) => unknown;
    makeStub: () => unknown;
    makeReact: () => Record<string, unknown>;
    makeExpress: (file: string) => Record<string, unknown>;
    makeGetter: (
      holder: unknown, name: string,
    ) => (...args: unknown[]) => unknown;
    makeConstant: (
      value: unknown,
    ) => (...args: unknown[]) => unknown;
    makeRouteContext: (
      method: string, path: string,
      params: unknown, query: unknown, body: unknown,
      headers: unknown,
    ) => {
      req: Record<string, unknown>;
      res: Record<string, unknown>;
      captured: {
        status: number; body: unknown; ended: boolean;
        headers: Record<string, unknown>;
      };
    };
    runRouteChain: (
      handlers: unknown, req: unknown, res: unknown,
      captured: unknown,
    ) => Promise<void>;
    setPending: (
      fn: (...args: unknown[]) => unknown,
      thisArg: unknown, args: unknown,
    ) => void;
    observePromise: (
      value: unknown,
      onOk: (value: unknown) => void,
      onError: (error: unknown) => void,
    ) => void;
    markDone: () => void;
    makeModuleArgs: (
      exportsObject: Record<string, unknown>,
      moduleObject: Record<string, unknown>,
      fromPath: string,
    ) => unknown[];
  }
  const sandbox: Record<string, unknown> = Object.create(null);
  sandbox.__bridge = bridge;
  const context = vm.createContext(sandbox);
  const sandboxApi = new vm.Script(
    `${PROBE_BOOTSTRAP_SOURCE}(__bridge)`,
    { filename: "probe-sandbox-bootstrap.js" },
  ).runInContext(context) as SandboxApi;
  delete sandbox.__bridge;
  // Realm prototypes, for member lookup that must stop before
  // the vm realm's Object/Function.prototype (host prototypes
  // never appear in the chain anymore).
  const vmObjectPrototype = Object.getPrototypeOf(sandboxApi.makeObject());
  const vmFunctionPrototype = Object.getPrototypeOf(sandboxApi.makeStub);

  // Wrap a function so calls record count, time, value, and
  // errors. The wrapper is a vm function; see the bootstrap.
  function instrument(
    nodeId: string, fn: (...args: unknown[]) => unknown,
  ): (...args: unknown[]) => unknown {
    return sandboxApi.wrapInstrument(nodeId, fn);
  }

  // Await a vm promise/thenable without host resolving
  // functions reaching probed code (a patched Promise.prototype
  // .then or custom thenable could otherwise capture them and
  // walk .constructor to the host Function).
  function awaitVm<T>(value: unknown, what: string): Promise<T> {
    const hostPromise = new Promise<T>((resolve, reject) => {
      sandboxApi.observePromise(
        value,
        (resolved) => resolve(resolved as T),
        (error) => reject(error));
    });
    return withTimeout(hostPromise, what);
  }

  // Invoke a vm function through a vm script so a synchronous
  // infinite loop hits the vm timeout. The function, this, and
  // args travel through the bootstrap's pending slot, never
  // through a reachable global.
  function invokeVm(
    fn: (...args: unknown[]) => unknown,
    thisArg: unknown,
    args: unknown,
    filename: string,
  ): unknown {
    sandboxApi.setPending(fn, thisArg, args);
    return new vm.Script("__codecelotInvoke()", { filename })
      .runInContext(context, { timeout: timeoutMs });
  }

  // Resolve a relative import to an indexed file path, if one exists.
  function resolveRelative(source: string, fromPath: string): string | undefined {
    const dir = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/")) : "";
    const parts: string[] = [];
    for (const part of `${dir}/${source}`.split("/")) {
      if (part === "." || part === "") continue;
      if (part === "..") parts.pop();
      else parts.push(part);
    }
    const base = parts.join("/").replace(/\?.*$/, "");
    return [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`,
      `${base}.vue`, base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx"),
      `${base}/index.ts`, `${base}/index.tsx`, `${base}/index.js`,
      `${base}/index.vue`]
      .find((candidate) => fileByPath.has(candidate));
  }

  // Vite @/ alias for the client src folder; match by path suffix.
  function resolveAlias(source: string): string | undefined {
    const rest = source.slice(2);
    return [...fileByPath.keys()].find((candidate) =>
      [rest, `${rest}.ts`, `${rest}.js`, `${rest}.vue`, `${rest}/index.ts`]
        .some((suffix) => candidate === suffix || candidate.endsWith(`/${suffix}`)));
  }

  // Resolve an import: relative files load, everything else is
  // a vm-realm stub created by the bootstrap.
  function requireFrom(
    source: string, fromPath: string,
  ): Record<string, unknown> {
    if (source.startsWith("@/")) {
      const target = resolveAlias(source);
      if (target) {
        if (!moduleCache.has(target)) {
          void loadModule(target, new Set([fromPath]));
        }
        return moduleCache.get(target)?.exports
          ?? sandboxApi.makeObject();
      }
    }
    if (source.startsWith(".")) {
      const target = resolveRelative(source, fromPath);
      if (target) {
        if (!moduleCache.has(target)) {
          void loadModule(target, new Set([fromPath]));
        }
        return moduleCache.get(target)?.exports
          ?? sandboxApi.makeObject();
      }
    }
    if (source === "express") return sandboxApi.makeExpress(fromPath);
    stubbedImports.push(source);
    if (source === "react" || source === "react/jsx-runtime"
      || source === "react-dom" || source === "react-dom/client") {
      return sandboxApi.makeReact();
    }
    return sandboxApi.makeStub() as Record<string, unknown>;
  }

  // Register one top-level binding from a loaded module: wrap
  // functions/classes for instrumentation and publish wrappers
  // for exported names. Runs host-side through the bridge; the
  // values are vm functions and the wrappers are vm functions.
  function registerBinding(
    path: string, name: string, value: unknown,
  ): void {
    const record = moduleCache.get(path);
    if (!record || typeof value !== "function") return;
    const isClass = /^class[\s{]/.test(
      Function.prototype.toString.call(value));
    if (isClass) {
      // Wrap prototype/static methods so this.method() calls
      // inside the class record too, preserving `this`.
      const cls = value as unknown as Record<string, unknown> & {
        prototype: Record<string, unknown>;
      };
      for (const node of index.nodes) {
        if (node.kind !== "method" || node.ownerName !== name
          || node.range.file !== path || node.name === "constructor") {
          continue;
        }
        for (const holder of [cls.prototype, cls]) {
          const descriptor = Object.getOwnPropertyDescriptor(
            holder, node.name);
          if (descriptor && typeof descriptor.value === "function"
            && descriptor.writable && descriptor.configurable) {
            holder[node.name] = instrument(
              node.id, descriptor.value as (...a: unknown[]) => unknown);
          }
        }
      }
      if (name in record.exports) record.exports[name] = value;
      else if (entryNode.ownerName === name
        && path === entryNode.range.file) {
        record.exports[name] = value;
      }
      return;
    }
    const node = nodeByFileAndName.get(`${path}\u0000${name}`);
    const wrapped = node
      ? instrument(node.id, value as (...args: unknown[]) => unknown)
      : value;
    // Publish the wrapper so importers and the entry call go
    // through instrumentation. Only for exported names: a
    // private helper must not become a fake export.
    if (name in record.exports) record.exports[name] = wrapped;
    else if (node && node.id === entryNodeId) {
      record.exports[name] = wrapped;
    }
  }

  // Race a promise against the probe timeout. Synchronous loops
  // are caught by the vm script timeout; this catches async work
  // that never settles.
  function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
    return Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(
          `Probe timed out after ${timeoutMs} ms while ${what}. ` +
          "The chain may loop forever or wait on something that never resolves.")),
          timeoutMs);
        promise.then(
          () => clearTimeout(timer),
          () => clearTimeout(timer));
      }),
    ]);
  }

  // Load one module inside the sandbox. Relative dependencies load and
  // finish first, so destructured imports see real bindings. The stack
  // set breaks import cycles instead of deadlocking on them.
  function loadModule(path: string, stack: Set<string>): Promise<ModuleRecord> {
    const inFlight = loading.get(path);
    if (inFlight) return inFlight;
    const record: ModuleRecord = { exports: sandboxApi.makeObject() };
    moduleCache.set(path, record);
    const promise = (async (): Promise<ModuleRecord> => {
      const file = fileByPath.get(path);
      if (!file) return record;
      const rawSource = scriptSourceOf(file);
      const jsxSource = /\.(tsx|jsx)$/.test(path)
        ? transformJsx(rawSource) : rawSource;
      const transformed = transformModuleSyntax(jsxSource, path);
      const code = stripTypes(transformed.code);
      const { exportLines, importSources } = transformed;
      const nextStack = new Set([...stack, path]);
      await Promise.all(importSources
        .filter((source) => source.startsWith(".") || source.startsWith("@/"))
        .map((source) => source.startsWith("@/")
          ? resolveAlias(source)
          : resolveRelative(source, path))
        .filter((target): target is string =>
          target !== undefined && !nextStack.has(target))
        .map((target) => loadModule(target, nextStack)));

      const maskedCode = maskNonCode(code);
      const names = [...maskedCode.matchAll(
        /(?:async\s+)?function\s+([\p{L}_$][\p{L}\p{N}_$]*)|const\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*=\s*(?:async\s*)?\(|class\s+([\p{L}_$][\p{L}\p{N}_$]*)|const\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*=\s*class\b/gu)]
        .map((match) => match[1] ?? match[2] ?? match[3] ?? match[4]);
      const registerLines = [...new Set(names)].map((name) =>
        `try { __register(${JSON.stringify(name)}, ${name}); } catch {}`).join("\n");
      const moduleObject = sandboxApi.makeObject();
      moduleObject.exports = record.exports;
      const moduleArgs = sandboxApi.makeModuleArgs(
        record.exports, moduleObject, path);
      // The wrapper is defined in the vm realm; its parameters
      // are vm objects/functions only (exports, module, require
      // and register wrappers, lazy-binding helpers, __jsx).
      const wrapper = new vm.Script(
        `(async (__exports, exports, module, __require, require, ` +
        `__dynamicImport, __register, __lazyBinding, __lazyDefault, ` +
        `__defineExport, __jsx) => {\n${code}\n` +
        `${exportLines.join("\n")}\n${registerLines}\n})`,
        { filename: path },
      ).runInContext(context) as (
        ...args: unknown[]) => unknown;
      try {
        const pending = invokeVm(
          wrapper, undefined, moduleArgs, path);
        await awaitVm<void>(pending, `loading ${path}`);
      } catch (error) {
        // vm errors come from another realm; match on the message.
        if (/Script execution timed out/.test(String(error))) {
          throw new Error(
            `Probe timed out after ${timeoutMs} ms while loading ${path}. ` +
            "Top-level code may loop forever.");
        }
        throw error;
      }
      // CommonJS files assign module.exports instead of using exports.
      if (moduleObject.exports !== record.exports) {
        Object.assign(record.exports, moduleObject.exports);
      }
      return record;
    })();
    loading.set(path, promise);
    return promise;
  }

  let entryNoteOuter = "";
  try {
    const entryModule = await withTimeout(
      loadModule(entry.range.file, new Set()),
      `loading ${entry.range.file}`);
    if (entry.kind === "route") {
      // Probe the registered handler chain with a mock req/res.
      const [method, ...pathParts] = entry.name.split(" ");
      const routePath = pathParts.join(" ") || "/";
      const registered = registeredRoutes.find((route) =>
        route.file === entry.range.file
        && (route.method === method || route.method === "ALL")
        && route.path === routePath)
        ?? registeredRoutes.find((route) =>
          (route.method === method || route.method === "ALL")
          && (route.path === routePath
            || routePath.endsWith(route.path)));
      if (!registered || registered.handlers.length === 0) {
        return { entryNodeId, results: resultsList(),
          errorText: `No runnable handler was captured for ${entry.name} ` +
            `while loading ${entry.range.file}. Route probe captures ` +
            "Express-style router/app registrations; other frameworks " +
            "or dynamically built routes cannot be probed this way yet. " +
            "Probe a named handler function instead." };
      }
      const parseMockObject = (name: string): Record<string, unknown> => {
        const raw = Object.prototype.hasOwnProperty.call(rawInputs, name)
          ? rawInputs[name] : undefined;
        if (!raw || raw.trim() === "") return {};
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error(`${name} mock must be a JSON object`);
        }
        return parsed as Record<string, unknown>;
      };
      let mockParams: Record<string, unknown>;
      let mockQuery: Record<string, unknown>;
      let mockBody: Record<string, unknown>;
      let mockHeaders: Record<string, unknown>;
      try {
        mockParams = parseMockObject("params");
        mockQuery = parseMockObject("query");
        mockBody = parseMockObject("body");
        mockHeaders = parseMockObject("headers");
      } catch (error) {
        return { entryNodeId, results: resultsList(),
          errorText: `Mock request is not valid: ${errorText(error)}` };
      }
      for (const segment of routePath.split("/")) {
        if (segment.startsWith(":") && !(segment.slice(1) in mockParams)) {
          mockParams[segment.slice(1)] = "1";
        }
      }
      // Mock req/res are vm objects; mock data is cloned into
      // the realm so handlers never see host objects.
      const { req, res, captured } = sandboxApi.makeRouteContext(
        method, routePath,
        sandboxApi.cloneValue(mockParams),
        sandboxApi.cloneValue(mockQuery),
        sandboxApi.cloneValue(mockBody),
        sandboxApi.cloneValue(mockHeaders));
      // Run middleware then handler inside the realm; next()
      // advances, next(err) and throws stop the chain like
      // Express error handling would surface them.
      const started = performance.now();
      let chainError: unknown;
      try {
        const pending = invokeVm(
          sandboxApi.runRouteChain as (
            ...args: unknown[]) => unknown,
          undefined,
          sandboxApi.makeArray([
            sandboxApi.makeArray(registered.handlers),
            req, res, captured,
          ]),
          entry.range.file);
        await awaitVm<void>(pending, `running ${entry.name}`);
      } catch (error) {
        chainError = error;
      }
      const millis = performance.now() - started;
      const note = stubbedImports.length
        ? ` Stubbed imports: ${[...new Set(stubbedImports)].join(", ")}.`
        : "";
      if (chainError) {
        results.set(entry.id, {
          nodeId: entry.id, status: "error", callCount: 1,
          selfMillis: millis, errorText: errorText(chainError),
        });
        return { entryNodeId, results: resultsList(),
          errorText: errorText(chainError) + note };
      }
      const summary = captured.ended
        ? `${captured.status} ${valueText(captured.body)}`
        : "handler finished without sending a response";
      results.set(entry.id, {
        nodeId: entry.id, status: "ok", callCount: 1,
        selfMillis: millis, valueText: summary,
      });
      return { entryNodeId, results: resultsList(),
        returnText: summary + note };
    }
    // Entry function: a direct export, a class method (static, or
    // instance on a freshly constructed object), a method on an
    // exported object, or a private binding published for us.
    // Own-property lookup only: an entry named constructor or
    // toString must never resolve through Object.prototype.
    let entryFn = (Object.prototype.hasOwnProperty.call(
      entryModule.exports, entry.name)
      ? entryModule.exports[entry.name] : undefined) as
      ((...args: unknown[]) => unknown) | undefined;
    let entryThis: unknown;
    let entryNote = entryNoteOuter;
    // Member lookup that stops before Object/Function.prototype,
    // so inherited builtins never pose as the probed method.
    const lookupMember = (holder: unknown, name: string):
      { value?: unknown; getter?: boolean } | undefined => {
      let current: unknown = holder;
      while (current !== null && current !== undefined
        && current !== Object.prototype
        && current !== Function.prototype
        && current !== vmObjectPrototype
        && current !== vmFunctionPrototype) {
        const descriptor = Object.getOwnPropertyDescriptor(current, name);
        if (descriptor) {
          return descriptor.get
            ? { getter: true }
            : { value: descriptor.value };
        }
        current = Object.getPrototypeOf(current);
      }
      return undefined;
    };
    const entryFileText = fileByPath.get(entry.range.file)?.text ?? "";
    const entryLineText = entryFileText
      .split(/\r\n|\r|\n/)[entry.range.startLine - 1] ?? "";
    const isPrivateMethod = entry.kind === "method"
      && entryLineText.includes(`#${entry.name}`);
    if (isPrivateMethod) {
      return { entryNodeId, results: resultsList(),
        errorText: `${entry.name} is a #private method of ` +
          `${entry.ownerName ?? "its class"}; #private members cannot ` +
          "be called from outside the class. Probe a public method " +
          "that uses it instead." };
    }
    if (typeof entryFn !== "function" && entry.kind === "method"
      && entry.ownerName) {
      const ownerExport = Object.prototype.hasOwnProperty.call(
        entryModule.exports, entry.ownerName)
        ? entryModule.exports[entry.ownerName] : undefined;
      const defaultExport = entryModule.exports.default;
      const cls = (typeof ownerExport === "function" ? ownerExport
        : typeof defaultExport === "function"
          && (entry.ownerName === "anonymous"
            || (defaultExport as { name?: string }).name === entry.ownerName)
          ? defaultExport : undefined) as
        (new (...args: unknown[]) => Record<string, unknown>) | undefined;
      if (cls) {
        const staticMember = entry.name === "constructor"
          ? undefined : lookupMember(cls, entry.name);
        if (staticMember && typeof staticMember.value === "function") {
          entryFn = instrument(
            entry.id, staticMember.value as (...a: unknown[]) => unknown);
          entryThis = cls;
        } else if (staticMember?.getter) {
          entryFn = instrument(entry.id,
            sandboxApi.makeGetter(cls, entry.name));
          entryThis = cls;
        } else {
          // Instance method (or the constructor node itself):
          // construct with mocked constructor arguments from the
          // constructor node's inputs, and say so in the result.
          const ctorNode = index.nodes.find((node) =>
            node.kind === "method" && node.name === "constructor"
            && node.ownerName === entry.ownerName
            && node.range.file === entry.range.file);
          const mockedNames: string[] = [];
          const ctorArgs = (ctorNode?.inputs ?? []).map((input) => {
            if (input.hasDefault || input.optional) return undefined;
            mockedNames.push(input.name);
            if (input.mockTemplate !== undefined) {
              return parseMockValue(input.mockTemplate, input.typeText, 0, mockContextFor(input));
            }
            const type = input.typeText.trim();
            if (type === "number" || type === "bigint") return 1;
            if (type === "string") return "";
            if (type === "boolean") return false;
            if (type.endsWith("[]") || type.startsWith("Array<")) return [];
            if (type === "Date") return new Date(0);
            return {};
          });
          let instance: Record<string, unknown>;
          try {
            instance = new cls(
              ...(sandboxApi.cloneValue(ctorArgs) as unknown[]));
          } catch (error) {
            return { entryNodeId, results: resultsList(),
              errorText: `Could not construct ${entry.ownerName} with ` +
                `mocked constructor arguments` +
                `${mockedNames.length ? ` (${mockedNames.join(", ")})` : ""}: ` +
                `${errorText(error)}. Probe a function that creates ` +
                "the instance instead." };
          }
          entryNoteOuter = entryNote = mockedNames.length
            ? ` Instance of ${entry.ownerName} created with mocked ` +
              `constructor arguments (${mockedNames.join(", ")}).`
            : ` Instance of ${entry.ownerName} created for the probe.`;
          if (entry.name === "constructor") {
            entryFn = instrument(entry.id,
              sandboxApi.makeConstant(instance));
            entryThis = instance;
          } else {
            const member = lookupMember(instance, entry.name);
            if (member && typeof member.value === "function") {
              entryFn = instrument(
                entry.id, member.value as (...a: unknown[]) => unknown);
              entryThis = instance;
            } else if (member?.getter) {
              entryFn = instrument(entry.id,
                sandboxApi.makeGetter(instance, entry.name));
              entryThis = instance;
            }
          }
        }
      }
    }
    if (typeof entryFn !== "function" && entry.kind === "method") {
      for (const value of Object.values(entryModule.exports)) {
        if (value && typeof value === "object") {
          const member = lookupMember(value, entry.name);
          if (member && typeof member.value === "function") {
            entryFn = instrument(
              entry.id, member.value as (...args: unknown[]) => unknown);
            entryThis = value;
            break;
          }
          if (member?.getter) {
            entryFn = instrument(entry.id,
              sandboxApi.makeGetter(value, entry.name));
            entryThis = value;
            break;
          }
        }
      }
    }
    if (typeof entryFn !== "function") {
      const hint = entry.kind === "method"
        ? " The class or object holding it could not be loaded; " +
          "export it, or probe a function that creates it."
        : "";
      return { entryNodeId, results: resultsList(),
        errorText: `Could not load ${entry.name} from ${entry.range.file} in the probe sandbox.${hint}` };
    }
    // Empty form fields omit the argument, so defaults and
    // optionals keep their declared behaviour instead of receiving
    // an empty string or a guessed zero.
    const args = entry.inputs.map((input) => {
      // Own property only: a parameter named constructor or
      // __proto__ must not read Object.prototype members as input.
      const raw = Object.prototype.hasOwnProperty.call(rawInputs, input.name)
        ? rawInputs[input.name] : undefined;
      if (raw === undefined || raw.trim() === "") return undefined;
      return parseMockValue(raw, input.typeText, 0, mockContextFor(input));
    });
    // Invoke inside a vm script so a synchronous infinite loop —
    // including one inside an async function before its first
    // await — hits the vm timeout instead of hanging the host.
    // Mock arguments are cloned into the vm realm first.
    let returned: unknown;
    try {
      returned = invokeVm(
        entryFn, entryThis, sandboxApi.cloneValue(args),
        entry.range.file);
    } catch (error) {
      if (/Script execution timed out/.test(String(error))) {
        const existing = results.get(entry.id);
        if (existing) {
          existing.status = "error";
          existing.errorText = `Timed out after ${timeoutMs} ms`;
        }
        throw new Error(
          `Probe timed out after ${timeoutMs} ms running ${entry.name}. ` +
          "The chain may loop forever.");
      }
      throw error;
    }
    returned = await awaitVm<unknown>(
      returned, `running ${entry.name}`);
    const note = entryNote + (stubbedImports.length
      ? ` Stubbed imports: ${[...new Set(stubbedImports)].join(", ")}.`
      : "");
    return {
      entryNodeId,
      results: resultsList(),
      returnText: valueText(returned) + note,
    };
  } catch (error) {
    const note = entryNoteOuter + (stubbedImports.length
      ? ` Stubbed imports: ${[...new Set(stubbedImports)].join(", ")}.`
      : "");
    return {
      entryNodeId,
      results: resultsList(),
      errorText: errorText(error) + note,
    };
  } finally {
    probeDone = true;
    sandboxApi.markDone();
    for (const timer of liveTimers.values()) {
      clearTimeout(timer);
      clearInterval(timer);
    }
    liveTimers.clear();
  }
}
