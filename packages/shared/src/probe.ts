// Probe: run one entry chain with mock inputs and record values per node.
// Execution happens in a vm context with no process, no fs, no network.
// Relative imports load from the provided files; other imports are stubbed
// and reported, so side effects are visible and contained.

import vm from "node:vm";
import type { GraphIndex, NodeRunResult, ProbeResult } from "./types.js";
import { scriptSourceOf, type SourceFile } from "./indexer.ts";
import { matchingBracket } from "./mock.ts";

// Turn a typed mock value from the form into a real value.
export function parseMockValue(raw: string, typeText: string): unknown {
  const text = raw.trim();
  if (typeText === "boolean") return text === "true";
  if (typeText === "Date") {
    const date = new Date(text);
    return Number.isNaN(date.getTime()) ? text : date;
  }
  if (typeText === "number" || typeText === "int" || typeText === "float") {
    const value = Number(text);
    return Number.isNaN(value) ? text : value;
  }
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      return JSON.parse(text);
    } catch {
      // fall through to shorthand handling
    }
    try {
      // Allow [red, teal] shorthand by quoting bare words.
      const jsonish = text.replace(/([A-Za-z_$][\w$]*)/g, (word) =>
        ["true", "false", "null"].includes(word) ? word : `"${word}"`);
      return JSON.parse(jsonish);
    } catch {
      return text;
    }
  }
  const single = text.replace(/^['"]|['"]$/g, "");
  // A bare value for an array type means a one-element array,
  // so typing cat! into a string[] field probes with ["cat!"].
  if (typeText.trim().endsWith("[]")) {
    return [parseMockValue(single, typeText.trim().slice(0, -2))];
  }
  return single;
}

// Short readable text for a value, capped so cards stay readable.
export function valueText(value: unknown): string {
  if (value === undefined) return "undefined";
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

// Strip TypeScript types so vm can run the source.
// This is a small scanner, not regex character classes: type
// annotations are skipped with bracket matching, so forms like
// const x: Record<'a', number> = ..., const { a }: T = ...,
// let x!: T, db.select<T>(...), and x as { a: string } all strip
// cleanly. (The old regex left those annotations in place, and V8
// reported them as "Missing initializer in const declaration".)

const TYPE_KEYWORDS = new Set([
  "keyof", "typeof", "infer", "readonly", "unique", "abstract",
  "asserts", "new", "is", "extends", "in", "out",
]);

// Skip whitespace and comments starting at i.
function skipSpace(text: string, i: number): number {
  while (i < text.length) {
    if (/\s/.test(text[i])) i++;
    else if (text.startsWith("//", i)) {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end;
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
    } else break;
  }
  return i;
}

// Index just past a quoted string or template literal at i.
// Template ${...} expressions are skipped with bracket matching.
function skipQuotedAt(text: string, i: number): number {
  const quote = text[i];
  i++;
  while (i < text.length) {
    if (text[i] === "\\") i += 2;
    else if (quote === "`" && text.startsWith("${", i)) {
      i = matchingBracket(text, i + 1) + 1;
    } else if (text[i] === quote) return i + 1;
    else i++;
  }
  return text.length;
}

// Consume one primary type at i; returns the index just past it,
// or i itself when no type starts there.
function consumePrimaryType(text: string, i: number): number {
  i = skipSpace(text, i);
  const ch = text[i];
  if (ch === undefined) return i;
  if (ch === "'" || ch === '"' || ch === "`") return skipQuotedAt(text, i);
  if (ch === "{" || ch === "(" || ch === "[") {
    return matchingBracket(text, i) + 1;
  }
  if (ch === "-" && /\d/.test(text[i + 1] ?? "")) {
    const match = text.slice(i).match(/^-\d+(\.\d+)?/);
    return i + (match?.[0].length ?? 1);
  }
  if (/\d/.test(ch)) {
    const match = text.slice(i).match(/^\d+(\.\d+)?/);
    return i + (match?.[0].length ?? 1);
  }
  const ident = text.slice(i).match(/^[A-Za-z_$][\w$]*/);
  if (!ident) return i;
  let end = i + ident[0].length;
  if (TYPE_KEYWORDS.has(ident[0])) {
    // keyof T, typeof x.y, infer U, readonly T[], new (...) => T
    const next = consumePrimaryType(text, end);
    return next > end ? consumeTypeSuffixes(text, next) : end;
  }
  // Dotted names: ns.Type, typeof posts.$inferSelect
  for (;;) {
    const dot = text.slice(end).match(/^\s*\.\s*[A-Za-z_$][\w$]*/);
    if (!dot) break;
    end += dot[0].length;
  }
  return consumeTypeSuffixes(text, end);
}

// Consume <args>, [], and .name suffixes after a primary type.
function consumeTypeSuffixes(text: string, i: number): number {
  for (;;) {
    const at = skipSpace(text, i);
    if (text[at] === "<") {
      i = matchingBracket(text, at) + 1;
    } else if (text.startsWith("[]", at)) {
      i = at + 2;
    } else if (text[at] === ".") {
      const dot = text.slice(at).match(/^\.\s*[A-Za-z_$][\w$]*/);
      if (!dot) return i;
      i = at + dot[0].length;
    } else {
      return i;
    }
  }
}

// Consume a full type expression at i: unions, intersections,
// conditionals, and function types included. Stops before the
// first token that cannot continue a type (=, ;, ,, ), ...).
export function consumeType(text: string, i: number): number {
  let end = consumePrimaryType(text, i);
  if (end === skipSpace(text, i)) return i;
  // "=>" continues a type only after a parenthesized parameter list:
  // (): string => body is an arrow function, (): () => string {}
  // returns a function type.
  let arrowAllowed = text[skipSpace(text, i)] === "(";
  for (;;) {
    const at = skipSpace(text, end);
    const ch = text[at];
    if (ch === "|" || ch === "&") {
      const next = consumePrimaryType(text, at + 1);
      if (next === skipSpace(text, at + 1)) return end;
      end = next;
      arrowAllowed = text[skipSpace(text, at + 1)] === "(";
    } else if (text.startsWith("=>", at) && arrowAllowed) {
      const next = consumeType(text, at + 2);
      if (next === at + 2) return end;
      end = next;
      arrowAllowed = false;
    } else if (text.slice(at).match(/^extends\b/)) {
      // Conditional type: T extends U ? A : B
      const condition = consumeType(text, at + "extends".length);
      const question = skipSpace(text, condition);
      if (text[question] !== "?") return end;
      const whenTrue = consumeType(text, question + 1);
      const colon = skipSpace(text, whenTrue);
      if (text[colon] !== ":") return end;
      end = consumeType(text, colon + 1);
    } else if (ch === "?") {
      // Mapped/conditional remnants; only continue past a full ? A : B.
      const whenTrue = consumeType(text, at + 1);
      const colon = skipSpace(text, whenTrue);
      if (text[colon] !== ":") return end;
      end = consumeType(text, colon + 1);
    } else {
      return end;
    }
  }
}

// Remove interface and type alias declarations (balanced bodies).
function stripTypeDeclarations(source: string): string {
  let code = removeSpans(source, /(?:^|\n)[ \t]*(?:export\s+)?(?:declare\s+)?interface\s+[A-Za-z_$][\w$]*(?:<[^>]*>)?(?:\s+extends\s+[^{]+)?\s*\{/g,
    (text, match) => matchingBracket(text, match.index + match[0].length - 1) + 1);
  code = removeSpans(code, /(?:^|\n)[ \t]*(?:export\s+)?(?:declare\s+)?type\s+[A-Za-z_$][\w$]*(?:<[^>]*>)?\s*=\s*/g,
    (text, match) => {
      let i = match.index + match[0].length;
      // Object and intersection aliases can span lines; consume the
      // type expression, then an optional semicolon.
      i = consumeType(text, i);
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
  let result = "";
  let last = 0;
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const end = endOf(source, match);
    if (end <= match.index) continue;
    const keep = match[0].startsWith("\n") ? "\n" : "";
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
  let result = "";
  let last = 0;
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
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
  let result = "";
  let i = 0;
  const pattern = /\b(const|let|var)\s+/g;
  let match: RegExpExecArray | null;
  let last = 0;
  while ((match = pattern.exec(source)) !== null) {
    let at = match.index + match[0].length;
    // One declaration can hold several declarators: let a: T, b: U;
    for (;;) {
      at = skipSpace(source, at);
      if (source[at] === "{" || source[at] === "[") {
        at = matchingBracket(source, at) + 1;
      } else {
        const ident = source.slice(at).match(/^[A-Za-z_$][\w$]*/);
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
      at = skipInitializer(source, at + 1);
      at = skipSpace(source, at);
      if (source[at] !== ",") break;
      at++;
    }
    pattern.lastIndex = Math.max(pattern.lastIndex, at);
  }
  return result + source.slice(last);
}

// Skip an initializer expression up to a top-level , or ; or the
// closing bracket of an enclosing for-loop header.
function skipInitializer(text: string, i: number): number {
  let depth = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuotedAt(text, i);
      continue;
    }
    if (text.startsWith("//", i)) {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end;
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

// Bracket stack top at a position: "(", "{", "[", or "" at top level.
// Strings and comments are skipped. Used to tell parameter lists
// apart from object literals: f({ a: 1, b: 2 }) is not annotated.
function bracketStackTop(text: string, upto: number): string {
  const stack: string[] = [];
  for (let i = 0; i < upto; i++) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuotedAt(text, i) - 1;
      continue;
    }
    if (text.startsWith("//", i)) {
      const end = text.indexOf("\n", i);
      i = end === -1 ? upto : Math.min(end, upto);
      continue;
    }
    if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? upto : Math.min(end + 2, upto);
      continue;
    }
    if ("([{".includes(ch)) stack.push(ch);
    else if (")]}".includes(ch)) stack.pop();
  }
  return stack[stack.length - 1] ?? "";
}

// Remove parameter annotations: (post: DbPost, count?: number = 1)
// and parameter properties: constructor(private db: Db).
function stripParameterAnnotations(source: string): string {
  let result = "";
  let last = 0;
  const pattern = /([(,]\s*(?:\.\.\.\s*)?(?:(?:private|public|protected|readonly|override)\s+)*[A-Za-z_$][\w$]*)\??\s*:/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const colon = match.index + match[0].length - 1;
    // Inside { } or [ ] this colon belongs to an object entry or a
    // destructuring rename, not a parameter annotation.
    if (bracketStackTop(source, colon) !== "(") continue;
    const typeEnd = consumeType(source, colon + 1);
    if (typeEnd <= colon + 1) continue;
    // The token after the type must end a parameter.
    const after = skipSpace(source, typeEnd);
    if (!",)=".includes(source[after] ?? "")) continue;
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
  const destructurePattern = /([(,]\s*)(\{|\[)/g;
  while ((match = destructurePattern.exec(result)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(result, open);
    let colon = skipSpace(result, close + 1);
    if (result[colon] === "?") colon = skipSpace(result, colon + 1);
    if (result[colon] !== ":") continue;
    if (bracketStackTop(result, colon) !== "(") continue;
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
function stripReturnAnnotations(source: string): string {
  let result = "";
  let last = 0;
  const pattern = /\)\s*:/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const colon = match.index + match[0].length - 1;
    const typeEnd = consumeType(source, colon + 1);
    if (typeEnd <= colon + 1) continue;
    const after = skipSpace(source, typeEnd);
    const follows = source[after];
    if (follows !== "{" && follows !== ";" && !source.startsWith("=>", after)) {
      continue;
    }
    result += source.slice(last, match.index + 1);
    last = typeEnd;
    pattern.lastIndex = typeEnd;
  }
  return result + source.slice(last);
}

// Remove "as T" / "satisfies T" casts with full type expressions.
function stripCasts(source: string): string {
  let result = "";
  let last = 0;
  const pattern = /\b(as|satisfies)\s+/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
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
  let result = "";
  let last = 0;
  const pattern = /([A-Za-z_$][\w$]*)\s*</g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(source, open);
    const after = skipSpace(source, close + 1);
    const inner = source.slice(open + 1, close);
    // Only when a call, template tag, or parameter list follows, and
    // the inside reads as types rather than a comparison chain.
    const callFollows = source[after] === "(" || source[after] === "`";
    const typeLike = /^[A-Za-z_$'"{\[(\s]/.test(inner)
      && !/[+\-*/%!?]/.test(inner.replace(/=>/g, ""));
    if (!callFollows || !typeLike) continue;
    result += source.slice(last, match.index) + match[1];
    last = close + 1;
    pattern.lastIndex = close + 1;
  }
  return result + source.slice(last);
}


// Remove typed field annotations inside class bodies:
// class Repo { db: Db; count: number = 0; #cache: Map<K, V>; }
// Abstract method signatures and index signatures go entirely.
function stripClassFields(source: string): string {
  const edits: Array<{ start: number; end: number }> = [];
  const classPattern = /\bclass\s+(?:[A-Za-z_$][\w$]*)?\s*(?:<[^>]*>)?[^{]*\{/g;
  let match: RegExpExecArray | null;
  while ((match = classPattern.exec(source)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(source, open);
    // Walk members at depth 1 of the class body.
    let i = open + 1;
    while (i < close) {
      i = skipSpace(source, i);
      if (i >= close) break;
      const memberStart = i;
      // Modifiers, in any order.
      let isAbstract = false;
      for (;;) {
        const modifier = source.slice(i).match(
          /^(private|public|protected|readonly|abstract|override|static|accessor|async|declare)\s+/);
        if (!modifier) break;
        if (modifier[1] === "abstract" || modifier[1] === "declare") {
          isAbstract = true;
        }
        i += modifier[0].length;
      }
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
      const name = source.slice(i).match(/^(#[A-Za-z_$][\w$]*|[A-Za-z_$][\w$]*)/);
      if (!name) {
        i++;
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
      // Skip the rest of the member: initializer, method body, or ;
      i = skipClassMember(source, i, close);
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
function skipClassMember(text: string, i: number, limit: number): number {
  let depth = 0;
  while (i < limit) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuotedAt(text, i);
      continue;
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

export function stripTypes(source: string): string {
  let code = source;
  code = code.replace(/^\s*import\s+type\s+[^;]+;/gm, "");
  code = code.replace(/^\s*export\s+type\s+\{[^}]+\}\s*(?:from\s+['"][^'"]+['"])?;?/gm, "");
  // declare statements carry no runtime code.
  code = removeSpans(code, /(?:^|\n)[ \t]*declare\s+(?:const|let|var|function|class|module|namespace|global)\b/g,
    (text, match) => {
      let i = match.index + match[0].length;
      // A declare block ends at its balanced body or its semicolon.
      let depth = 0;
      while (i < text.length) {
        const ch = text[i];
        if (ch === "'" || ch === '"' || ch === "`") {
          i = skipQuotedAt(text, i);
          continue;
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
  // Enums become plain objects with auto-incremented values.
  code = replaceSpans(
    code,
    /(?:^|\n)([ \t]*)(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)\s*\{/g,
    (text, match) => {
      const open = match.index + match[0].length - 1;
      const close = matchingBracket(text, open);
      const body = text.slice(open + 1, close);
      const entries: string[] = [];
      let nextValue = 0;
      for (const part of body.split(",")) {
        const entry = part.trim().match(
          /^['"]?([A-Za-z_$][\w$]*)['"]?\s*(?:=\s*('[^']*'|"[^"]*"|-?\d+))?$/);
        if (!entry) continue;
        if (entry[2] === undefined) {
          entries.push(`${entry[1]}: ${nextValue}`);
          nextValue++;
        } else {
          entries.push(`${entry[1]}: ${entry[2]}`);
          if (/^-?\d+$/.test(entry[2])) nextValue = Number(entry[2]) + 1;
        }
      }
      const lead = match[0].startsWith("\n") ? "\n" : "";
      return {
        end: close + 1,
        replacement: `${lead}${match[1]}const ${match[2]} = { ${entries.join(", ")} };`,
      };
    });
  code = stripVariableAnnotations(code);
  code = stripParameterAnnotations(code);
  code = stripReturnAnnotations(code);
  code = stripCasts(code);
  code = stripGenericArguments(code);
  // Class heritage: class X<T> extends Y implements A, B {
  code = code.replace(/\bclass\s+([A-Za-z_$][\w$]*)\s*<[^>]*>/g, "class $1");
  code = removeSpans(code, /\bimplements\s+/g, (text, match) => {
    let i = match.index + match[0].length;
    for (;;) {
      i = consumeType(text, i);
      i = skipSpace(text, i);
      if (text[i] !== ",") return i;
      i++;
    }
  });
  // Modifiers with no runtime meaning.
  code = code.replace(
    /\b(?:private|public|protected|readonly|abstract|override|accessor)\s+(?=[A-Za-z_$#][\w$]*\s*[?!]?\s*[:=(])/g,
    "");
  code = stripClassFields(code);
  // Non-null assertions: x!.y, foo()!, x!;
  code = code.replace(
    /([A-Za-z_$][\w$]*|\)|\])!(?=[.\[(;,)\]}?:]|\s*$)/gm, "$1");
  // Angle-bracket casts in .ts files: const x = <Type>value;
  code = code.replace(/(=\s*)<[A-Za-z_$][\w$<>\[\]|& ,.]*>/g, "$1");
  return code;
}

// One named binding from an import/export list: "a", "a as b", "type A".
// Returns [sourceName, localName], or null for type-only entries.
function parseBinding(part: string): [string, string] | null {
  const text = part.trim();
  if (!text || text.startsWith("type ")) return null;
  const match = text.match(/^([A-Za-z_$][\w$]*|'[^']+'|"[^"]+")(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
  if (!match) return null;
  const sourceName = match[1].replace(/^['"]|['"]$/g, "");
  return [sourceName, match[2] ?? sourceName];
}

// Rewrite ESM import/export syntax to sandbox require/exports calls.
// Every import form is handled: default, named, namespace, mixed,
// side-effect, and re-exports. Export lists are collected and returned
// separately so they run after the module body (const bindings exist
// by then) and before function registration (instrumentation wins).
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
  code = code.replace(
    /^\s*import\s+['"`]([^'"`]+)['"`]\s*;?/gm,
    (_whole, from: string) => `${requireCall(from)};`,
  );
  // Imports with bindings, possibly multiline.
  code = code.replace(
    /^\s*import\s+([\s\S]*?)\s+from\s+['"`]([^'"`]+)['"`]\s*;?/gm,
    (_whole, clause: string, from: string) => {
      // Type-only imports load nothing. A lone "type" clause is a
      // default binding named type, which is valid and kept.
      if (/^type\s+(?:\{|\*|[A-Za-z_$])/.test(clause.trim())) return "";
      const moduleName = `__mod${moduleCounter++}`;
      const lines = [`const ${moduleName} = ${requireCall(from)};`];
      let rest = clause.trim();
      const namedMatch = rest.match(/\{([\s\S]*)\}/);
      if (namedMatch) {
        const names = namedMatch[1].split(",")
          .map(parseBinding)
          .filter((binding): binding is [string, string] => binding !== null)
          .map(([sourceName, localName]) =>
            sourceName === localName ? sourceName : `${sourceName}: ${localName}`)
          .join(", ");
        if (names) lines.push(`const { ${names} } = ${moduleName};`);
        rest = rest.replace(/\{[\s\S]*\}/, "").replace(/,\s*$/, "").trim();
      }
      const namespaceMatch = rest.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
      if (namespaceMatch) {
        lines.push(`const ${namespaceMatch[1]} = ${moduleName};`);
        rest = rest.replace(namespaceMatch[0], "").replace(/,\s*$/, "").trim();
      }
      const defaultMatch = rest.match(/^([A-Za-z_$][\w$]*)$/);
      if (defaultMatch) {
        // Default binding falls back to the module itself (CommonJS shape).
        lines.push(
          `const ${defaultMatch[1]} = ${moduleName}.default ?? ${moduleName};`);
      }
      return lines.join("\n");
    },
  );
  // Type-only re-exports load nothing.
  code = code.replace(
    /^\s*export\s+type\s+\{[^}]+\}\s*(?:from\s+['"][^'"]+['"])?;?/gm, "");
  // Re-export everything: export * from "x"; / export * as ns from "x";
  code = code.replace(
    /^\s*export\s+\*(?:\s+as\s+([A-Za-z_$][\w$]*))?\s+from\s+['"`]([^'"`]+)['"`]\s*;?/gm,
    (_whole, namespace: string | undefined, from: string) => namespace
      ? `__exports.${namespace} = ${requireCall(from)};`
      : `Object.assign(__exports, ${requireCall(from)});`,
  );
  // Re-export named: export { a, b as c } from "x";
  code = code.replace(
    /^\s*export\s+\{([^}]+)\}\s+from\s+['"`]([^'"`]+)['"`]\s*;?/gm,
    (_whole, list: string, from: string) => {
      const moduleName = `__mod${moduleCounter++}`;
      const lines = [`const ${moduleName} = ${requireCall(from)};`];
      for (const part of list.split(",")) {
        const binding = parseBinding(part);
        if (binding) lines.push(`__exports.${binding[1]} = ${moduleName}.${binding[0]};`);
      }
      return lines.join("\n");
    },
  );
  // Export list of local bindings: export { a, b as c };
  code = code.replace(
    /^\s*export\s+\{([^}]+)\}\s*;?/gm,
    (_whole, list: string) => {
      for (const part of list.split(",")) {
        const binding = parseBinding(part);
        if (binding) exportLines.push(`__exports.${binding[1]} = ${binding[0]};`);
      }
      return "";
    },
  );
  code = code.replace(/export\s+default\s+/g, "__exports.default = ");
  // Exported declarations publish their binding after the body runs,
  // so importing modules see const/class values, not only functions.
  for (const match of code.matchAll(
    /^\s*export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm)) {
    exportLines.push(`__exports.${match[1]} = ${match[1]};`);
  }
  code = code.replace(
    /export\s+(?=(?:async\s+)?function|const|let|var|class|abstract\s+class)/g, "");
  // Dynamic import and import.meta, common in app entry files.
  code = code.replace(/\bimport\s*\(/g, "__dynamicImport(");
  code = code.replace(
    /\bimport\.meta\b/g,
    `({ url: ${JSON.stringify(`file:///probe-sandbox/${path}`)}, env: {} })`);
  return { code, exportLines, importSources };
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

// Run the probe. files are workspace sources; entryNodeId picks the chain.
export async function runProbe(
  files: SourceFile[],
  index: GraphIndex,
  entryNodeId: string,
  rawInputs: Record<string, string>,
): Promise<ProbeResult> {
  const entry = index.nodes.find((node) => node.id === entryNodeId);
  if (!entry) return { entryNodeId, results: [], errorText: "Entry node not found in index." };
  if (entry.kind === "component" || entry.kind === "store") {
    return { entryNodeId, results: [], errorText:
      `${entry.name} is a ${entry.kind} node, structure rather than a runnable chain. ` +
      `Probe one of the functions inside ${entry.range.file} instead.` };
  }

  const results = new Map<string, NodeRunResult>();
  const nodeByFileAndName = new Map(index.nodes.map((node) => [node.id, node]));
  const fileByPath = new Map(files.map((file) => [file.path, file]));
  const moduleCache = new Map<string, ModuleRecord>();
  const loading = new Map<string, Promise<ModuleRecord>>();
  const stubbedImports: string[] = [];

  // Wrap a function so calls record count, time, value, and errors.
  function instrument(nodeId: string, fn: (...args: unknown[]) => unknown) {
    return (...args: unknown[]) => {
      const started = performance.now();
      const existing = results.get(nodeId) ?? {
        nodeId, status: "ok" as const, callCount: 0, selfMillis: 0,
      };
      existing.callCount++;
      results.set(nodeId, existing);
      const recordOk = (value: unknown) => {
        existing.selfMillis += performance.now() - started;
        existing.status = "ok";
        existing.valueText = valueText(value);
        return value;
      };
      const recordError = (error: unknown) => {
        existing.selfMillis += performance.now() - started;
        existing.status = "error";
        existing.errorText = error instanceof Error ? error.message : String(error);
        throw error;
      };
      try {
        const value = fn(...args);
        if (value && typeof (value as Promise<unknown>).then === "function") {
          return (value as Promise<unknown>).then(recordOk, recordError);
        }
        return recordOk(value);
      } catch (error) {
        return recordError(error);
      }
    };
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

  // Resolve an import: relative files load, everything else is a stub.
  function requireFrom(source: string, fromPath: string): Record<string, unknown> {
    if (source.startsWith("@/")) {
      const target = resolveAlias(source);
      if (target) {
        if (!moduleCache.has(target)) void loadModule(target, new Set([fromPath]));
        return moduleCache.get(target)?.exports ?? {};
      }
    }
    if (source.startsWith(".")) {
      const target = resolveRelative(source, fromPath);
      if (target) {
        // Dependencies are preloaded before this module runs, so the
        // record normally exists; a cycle or dynamic import may race,
        // in which case the shared exports object fills in as it loads.
        if (!moduleCache.has(target)) void loadModule(target, new Set([fromPath]));
        return moduleCache.get(target)?.exports ?? {};
      }
    }
    stubbedImports.push(source);
    return makeStub() as Record<string, unknown>;
  }

  // Load one module inside the sandbox. Relative dependencies load and
  // finish first, so destructured imports see real bindings. The stack
  // set breaks import cycles instead of deadlocking on them.
  function loadModule(path: string, stack: Set<string>): Promise<ModuleRecord> {
    const inFlight = loading.get(path);
    if (inFlight) return inFlight;
    const record: ModuleRecord = { exports: {} };
    moduleCache.set(path, record);
    const promise = (async (): Promise<ModuleRecord> => {
      const file = fileByPath.get(path);
      if (!file) return record;
      const transformed = transformModuleSyntax(scriptSourceOf(file), path);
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

      const names = [...code.matchAll(/(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g)]
        .map((match) => match[1] ?? match[2]);
      const registerLines = names.map((name) =>
        `try { __register(${JSON.stringify(name)}, ${name}); } catch {}`).join("\n");
      const moduleObject: { exports: Record<string, unknown> } = { exports: record.exports };
      const context = vm.createContext({
        console: { log: () => {}, warn: () => {}, error: () => {} },
        __exports: record.exports,
        exports: record.exports,
        module: moduleObject,
        __require: (source: string, fromPath: string) => requireFrom(source, fromPath),
        require: (source: string) => requireFrom(source, path),
        __dynamicImport: async (source: string) => {
          if (typeof source === "string" && source.startsWith(".")) {
            const target = resolveRelative(source, path);
            if (target) return (await loadModule(target, nextStack)).exports;
          }
          stubbedImports.push(String(source));
          return makeStub();
        },
        __register: (name: string, value: unknown) => {
          if (typeof value !== "function") return;
          const node = nodeByFileAndName.get(`${path}#${name}`);
          record.exports[name] = node
            ? instrument(node.id, value as (...args: unknown[]) => unknown)
            : value;
        },
        setTimeout, clearTimeout, Promise, JSON, Math, Date,
        // Vue <script setup> compiler macros have no runtime import;
        // give them inert shapes so component scripts load in probe.
        defineProps: () => ({}),
        defineEmits: () => () => {},
        defineExpose: () => {},
        defineOptions: () => {},
        defineModel: () => ({ value: undefined }),
        withDefaults: (_props: unknown, defaults: unknown) => defaults ?? {},
        process: { cwd: () => "/probe-sandbox", env: {} },
      });
      const script = new vm.Script(
        `(async () => {\n${code}\n${exportLines.join("\n")}\n${registerLines}\n})()`,
        { filename: path });
      await (script.runInContext(context, { timeout: 5000 }) as Promise<void>);
      // CommonJS files assign module.exports instead of using exports.
      if (moduleObject.exports !== record.exports) {
        Object.assign(record.exports, moduleObject.exports);
      }
      return record;
    })();
    loading.set(path, promise);
    return promise;
  }

  try {
    const entryModule = await loadModule(entry.range.file, new Set());
    const entryFn = entryModule.exports[entry.name] as
      ((...args: unknown[]) => Promise<unknown>) | undefined;
    if (!entryFn) {
      return { entryNodeId, results: [...results.values()],
        errorText: `Could not load ${entry.name} from ${entry.range.file} in the probe sandbox.` };
    }
    const args = entry.inputs.map((input) =>
      parseMockValue(rawInputs[input.name] ?? "", input.typeText));
    const returned = await entryFn(...args);
    const note = stubbedImports.length
      ? ` Stubbed imports: ${[...new Set(stubbedImports)].join(", ")}.`
      : "";
    return {
      entryNodeId,
      results: [...results.values()],
      returnText: valueText(returned) + note,
    };
  } catch (error) {
    const note = stubbedImports.length
      ? ` Stubbed imports: ${[...new Set(stubbedImports)].join(", ")}.`
      : "";
    return {
      entryNodeId,
      results: [...results.values()],
      errorText: (error instanceof Error ? error.message : String(error)) + note,
    };
  }
}
