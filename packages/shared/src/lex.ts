// Lexical helpers shared by the indexer, probe stripper, and mock
// resolver: masking strings/comments/regex/template literals so
// scanners never read code inside them, bracket matching, line
// offsets, and consuming TypeScript type expressions.
// Masking preserves length and newlines, so offsets and line
// numbers in masked text are true to the original.

export interface NonCodeSpan {
  start: number;
  end: number; // exclusive
  kind: "string" | "comment" | "regex" | "template" | "jsx-text";
}

const REGEX_ALLOWED_AFTER_KEYWORD = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete",
  "void", "case", "do", "else", "yield", "await", "throw",
]);

// Scan source and return the spans that are not code: quoted
// strings, comments, regex literals, and the literal parts of
// template strings. Code inside template ${...} is code and is
// scanned normally, so calls there still count.
export function nonCodeSpans(text: string): NonCodeSpan[] {
  const spans: NonCodeSpan[] = [];
  // Template nesting: each entry is the brace depth at which a }
  // closes the ${...} and returns to template literal text.
  const templateDepths: number[] = [];
  let braceDepth = 0;
  // Whether a / here would start a regex (true) or divide (false).
  let regexAllowed = true;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    // Inside template literal text (not in a ${...}).
    if (templateDepths.length > 0
      && braceDepth === templateDepths[templateDepths.length - 1] - 1) {
      const start = i;
      while (i < text.length) {
        if (text[i] === "\\") { i += 2; continue; }
        if (text[i] === "`" || text.startsWith("${", i)) break;
        i++;
      }
      if (i > start) spans.push({ start, end: i, kind: "template" });
      if (text[i] === "`") {
        spans.push({ start: i, end: i + 1, kind: "template" });
        templateDepths.pop();
        i++;
        regexAllowed = false;
        continue;
      }
      if (text.startsWith("${", i)) {
        spans.push({ start: i, end: i + 2, kind: "template" });
        braceDepth++;
        i += 2;
        regexAllowed = true;
        continue;
      }
      break; // unterminated template
    }
    // An apostrophe between word characters is JSX text or prose
    // (don't, it's), never a string opener: pairing it with the
    // next apostrophe would mask real code and expose text as code.
    if (ch === "'"
      && /[\p{L}\p{N}_$]/u.test(text[i - 1] ?? "")
      && /[\p{L}\p{N}_$]/u.test(text[i + 1] ?? "")) {
      regexAllowed = false;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const start = i;
      i++;
      while (i < text.length && text[i] !== ch && text[i] !== "\n") {
        if (text[i] === "\\") i++;
        i++;
      }
      if (text[i] === ch) i++;
      spans.push({ start, end: i, kind: "string" });
      regexAllowed = false;
      continue;
    }
    if (ch === "`") {
      spans.push({ start: i, end: i + 1, kind: "template" });
      templateDepths.push(braceDepth + 1);
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      const stop = end === -1 ? text.length : end;
      spans.push({ start: i, end: stop, kind: "comment" });
      i = stop;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end === -1 ? text.length : end + 2;
      spans.push({ start: i, end: stop, kind: "comment" });
      i = stop;
      continue;
    }
    if (ch === "/" && regexAllowed) {
      // Regex literal: scan to the closing /, respecting [classes].
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < text.length && text[j] !== "\n") {
        const c = text[j];
        if (c === "\\") { j += 2; continue; }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) { closed = true; break; }
        j++;
      }
      if (closed) {
        j++;
        while (j < text.length) { // flags
          const c = text.charCodeAt(j);
          if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) j++;
          else break;
        }
        spans.push({ start: i, end: j, kind: "regex" });
        i = j;
        regexAllowed = false;
        continue;
      }
      // Not a regex after all; fall through as an operator.
    }
    const code = text.charCodeAt(i);
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)
      || ch === "_" || ch === "$"
      || (code > 127 && /[\p{L}_$]/u.test(ch))) {
      // Scan the word in place; slicing the rest of the file for a
      // regex match on every identifier is quadratic on big files.
      let end = i + 1;
      while (end < text.length) {
        const c = text.charCodeAt(end);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)
          || (c >= 48 && c <= 57) || text[end] === "_" || text[end] === "$"
          || (c > 127 && /[\p{L}\p{N}_$]/u.test(text[end]))) {
          end++;
        } else break;
      }
      const wordLength = end - i;
      regexAllowed = wordLength >= 2 && wordLength <= 10
        && REGEX_ALLOWED_AFTER_KEYWORD.has(text.slice(i, end));
      i = end;
      continue;
    }
    if (code >= 48 && code <= 57) {
      let end = i + 1;
      while (end < text.length) {
        const c = text.charCodeAt(end);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)
          || (c >= 48 && c <= 57) || c === 95 || c === 46) end++;
        else break;
      }
      i = end;
      regexAllowed = false;
      continue;
    }
    if (ch === "{") braceDepth++;
    if (ch === "}") {
      braceDepth--;
      // A } closing a template ${...} resumes literal text; the
      // template check at the top of the loop handles it. Mark the
      // closing brace itself as template so scanners skip it.
      if (templateDepths.length > 0
        && braceDepth === templateDepths[templateDepths.length - 1] - 1) {
        spans.push({ start: i, end: i + 1, kind: "template" });
        i++;
        continue;
      }
    }
    if (ch > " ") {
      // After ) ] } a / divides; after other punctuation it can
      // start a regex. ++ and -- end an operand, so / divides.
      // After < a / is a JSX closing tag far more often than a
      // regex operand, so it never starts a regex here.
      const doubled = (ch === "+" || ch === "-") && text[i + 1] === ch;
      regexAllowed = ch !== ")" && ch !== "]" && ch !== "}" && ch !== "<"
        && !doubled;
      if (doubled) i++;
    }
    i++;
  }
  return spans;
}

// True when offset sits inside a non-code span (binary search).
export function insideSpans(spans: NonCodeSpan[], offset: number): boolean {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offset < spans[mid].start) hi = mid - 1;
    else if (offset >= spans[mid].end) lo = mid + 1;
    else return true;
  }
  return false;
}

// The span containing offset, if any.
export function spanAt(
  spans: NonCodeSpan[], offset: number,
): NonCodeSpan | undefined {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offset < spans[mid].start) hi = mid - 1;
    else if (offset >= spans[mid].end) lo = mid + 1;
    else return spans[mid];
  }
  return undefined;
}

// Source with every non-code character blanked to a space.
// Newlines survive, so lines and offsets stay true.
export function maskNonCode(text: string): string {
  return maskAndSpans(text).masked;
}

// Blank every span in text, preserving length and newlines.
// Spans may overlap or arrive unsorted (JSX text spans merge with
// string/comment spans in the indexer); overlaps blank once.
export function maskSpans(text: string, spans: NonCodeSpan[]): string {
  if (spans.length === 0) return text;
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const parts: string[] = [];
  let last = 0;
  for (const span of sorted) {
    const start = Math.max(span.start, last);
    if (span.end <= start) continue;
    parts.push(text.slice(last, start));
    const slice = text.slice(start, span.end);
    parts.push(slice.includes("\n")
      ? slice.replace(/[^\n]/g, " ")
      : " ".repeat(slice.length));
    last = span.end;
  }
  parts.push(text.slice(last));
  return parts.join("");
}

// Masked text and its spans from one scan, for callers needing both.
export function maskAndSpans(
  text: string,
): { masked: string; spans: NonCodeSpan[] } {
  const spans = nonCodeSpans(text);
  return { masked: maskSpans(text, spans), spans };
}

// Seed the mask cache when a caller already masked this text, so
// bracket matching on the original does not rescan the file.
const MASK_CACHE_MIN_CHARS = 1024;
const MASK_CACHE_MAX_CHARS = 32_000_000;
let maskCacheChars = 0;
function cacheMask(text: string, masked: string): void {
  if (text.length < MASK_CACHE_MIN_CHARS) return;
  const existing = maskCache.get(text);
  if (existing !== undefined) maskCacheChars -= existing.length;
  maskCache.delete(text);
  maskCache.set(text, masked);
  maskCacheChars += masked.length;
  while (maskCacheChars > MASK_CACHE_MAX_CHARS && maskCache.size > 1) {
    const oldest = maskCache.keys().next().value;
    if (oldest === undefined) break;
    maskCacheChars -= maskCache.get(oldest)?.length ?? 0;
    maskCache.delete(oldest);
  }
}
export function primeMaskCache(text: string, masked: string): void {
  cacheMask(text, masked);
}

// Offsets of the first character of each line (line 1 at index 0).
export function lineOffsetsOf(text: string): number[] {
  const offsets = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") offsets.push(i + 1);
  }
  return offsets;
}

// 1-based line containing offset, via binary search over offsets.
export function lineAtOffset(offsets: number[], offset: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

// 0-based column of offset within its line.
export function columnAtOffset(offsets: number[], offset: number): number {
  const line = lineAtOffset(offsets, offset);
  return offset - offsets[line - 1];
}

// Small mask cache: bracket matching is called many times on the
// same text, and re-masking each time would be quadratic. A few
// entries cover interleaved files without holding every source.
const maskCache = new Map<string, string>();
export function maskedCached(text: string): string {
  let masked = maskCache.get(text);
  if (masked === undefined) {
    // No quote, backtick, or slash: nothing can be non-code.
    masked = (text.includes("'") || text.includes('"')
      || text.includes("`") || text.includes("/"))
      ? maskNonCode(text) : text;
    cacheMask(text, masked);
  }
  return masked;
}

// Index of the closing bracket matching the opening bracket at
// openIndex. Strings, comments, regexes, and template literal
// parts are masked first, so braces inside them never count.
export function matchingBracket(text: string, openIndex: number): number {
  return matchingBracketMasked(maskedCached(text), openIndex);
}

// matchingBracket for text that is already masked; avoids
// re-masking a whole file on every bracket lookup.
export function matchingBracketMasked(masked: string, openIndex: number): number {
  const pairs: Record<string, string> = { "{": "}", "(": ")", "[": "]", "<": ">" };
  const open = masked[openIndex];
  const close = pairs[open];
  if (!close) return masked.length - 1;
  let depth = 0;
  for (let i = openIndex; i < masked.length; i++) {
    const ch = masked[i];
    if (open === "<" && masked.startsWith("=>", i)) { i++; continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return masked.length - 1;
}

// Opening bracket matching the closing bracket at closeIndex.
export function matchingOpenBracket(text: string, closeIndex: number): number {
  const pairs: Record<string, string> = { "}": "{", ")": "(", "]": "[", ">": "<" };
  const masked = maskedCached(text);
  const close = masked[closeIndex];
  const open = pairs[close];
  if (!open) return -1;
  let depth = 0;
  for (let i = closeIndex; i >= 0; i--) {
    const ch = masked[i];
    if (ch === close) depth++;
    else if (ch === open) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Split on a separator at bracket depth zero. Masked text decides
// depth, so separators inside strings/templates never split.
export function splitTopLevel(text: string, separator: string): string[] {
  const masked = maskedCached(text);
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    if (masked.startsWith("=>", i)) { i++; continue; }
    // Shift operators are not generic brackets: enum values
    // (1 << 2) and defaults (x = a >> 1) split on their commas,
    // while nested generics (Array<number>>) still close.
    if ((masked.startsWith("<<", i) || masked.startsWith(">>", i))
      && /^\s*[0-9A-Za-z_$]/.test(masked.slice(i + 2))) {
      i++;
      continue;
    }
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

// Skip whitespace and comments starting at i.
export function skipSpace(text: string, i: number): number {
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
export function skipQuotedAt(text: string, i: number): number {
  const quote = text[i];
  i++;
  while (i < text.length) {
    if (text[i] === "\\") i += 2;
    else if (quote === "`" && text.startsWith("${", i)) {
      i = skipTemplateExpression(text, i + 2);
    } else if (text[i] === quote) return i + 1;
    else i++;
  }
  return text.length;
}

// Skip a template ${...} expression starting just after ${.
// Returns the index just past the closing }. Masked bracket
// matching cannot do this: masking blanks both ${ and its }.
function skipTemplateExpression(text: string, i: number): number {
  let depth = 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuotedAt(text, i);
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return text.length;
}

const TYPE_KEYWORDS = new Set([
  "keyof", "typeof", "infer", "readonly", "unique", "abstract",
  "asserts", "new", "is", "extends", "in", "out",
]);

// Consume one primary type at i; returns the index just past it,
// or i itself when no type starts there.
function consumePrimaryType(text: string, i: number): number {
  i = skipSpace(text, i);
  const ch = text[i];
  if (ch === undefined) return i;
  if (ch === "'" || ch === '"' || ch === "`") return skipQuotedAt(text, i);
  if (ch === "{" || ch === "(" || ch === "[") {
    // Suffixes apply here too: { id: string }[], [string, number][]
    return consumeTypeSuffixes(text, matchingBracket(text, i) + 1);
  }
  if (ch === "-" && /\d/.test(text[i + 1] ?? "")) {
    const match = text.slice(i).match(/^-\d+(\.\d+)?/);
    return i + (match?.[0].length ?? 1);
  }
  if (/\d/.test(ch)) {
    const match = text.slice(i).match(/^\d+(\.\d+)?/);
    return i + (match?.[0].length ?? 1);
  }
  const ident = text.slice(i).match(/^[\p{L}_$][\p{L}\p{N}_$]*/u);
  if (!ident) return i;
  let end = i + ident[0].length;
  if (TYPE_KEYWORDS.has(ident[0])) {
    // keyof T, typeof x.y, infer U, readonly T[], new (...) => T
    const next = consumePrimaryType(text, end);
    return next > end ? consumeTypeSuffixes(text, next) : end;
  }
  // Dotted names: ns.Type, typeof posts.$inferSelect
  for (;;) {
    const dot = text.slice(end).match(/^\s*\.\s*[\p{L}_$][\p{L}\p{N}_$]*/u);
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
    } else if (text[at] === "[") {
      // Indexed access type: MapObject["objectType"], T[K]
      i = matchingBracket(text, at) + 1;
    } else if (text[at] === ".") {
      const dot = text.slice(at).match(/^\.\s*[\p{L}_$][\p{L}\p{N}_$]*/u);
      if (!dot) return i;
      i = at + dot[0].length;
    } else {
      return i;
    }
  }
}

// Consume a full type expression at i: unions (including a leading
// | on its own line), intersections, conditionals, type predicates
// (x is T, asserts x is T), and function types. Stops before the
// first token that cannot continue a type (=, ;, ,, ), ...).
export function consumeType(text: string, i: number): number {
  let start = skipSpace(text, i);
  // Leading-pipe union: type X =\n  | 'a'\n  | 'b';
  if (text[start] === "|" || text[start] === "&") start++;
  let end = consumePrimaryType(text, start);
  if (end === skipSpace(text, start)) return i;
  // "=>" continues a type only after a parenthesized parameter list:
  // (): string => body is an arrow function, (): () => string {}
  // returns a function type.
  let arrowAllowed = text[skipSpace(text, start)] === "("
    // Constructor type: new (...args: unknown[]) => Record<...>
    || /^new\s*\(/.test(text.slice(skipSpace(text, start)));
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
    } else if (text.slice(at).match(/^is\b/)) {
      // Type predicate: x is T
      const next = consumeType(text, at + 2);
      if (next === at + 2) return end;
      end = next;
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
      // A bare ? after a type is a ternary in value position
      // (x as string ? 1 : 2), never a type continuation.
      // Conditional types reach ? only through the extends branch
      // above; mapped types consume ? inside their { ... } primary.
      return end;
    } else {
      return end;
    }
  }
}

// True when the inside of <...> reads as type arguments or type
// parameters, not a comparison chain: select<{ id?: string;
// nested: { count?: number } }>() is generics (the ? and ; live
// inside balanced object types), a < b ? c : d > (e) is not (the
// ? and : sit at the top level with no extends to make them a
// conditional type). Balanced { } [ ] ( ) groups and quoted
// literal types are removed before the operator check, so nested
// object/function/tuple types never trip it.
export function isGenericArgumentList(inner: string): boolean {
  let stripped = "";
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuotedAt(inner, i);
      stripped += "T";
      continue;
    }
    if ("([{".includes(ch)) {
      // Skip the balanced group; nested groups go with it.
      const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
      const stack = [pairs[ch]];
      i++;
      while (i < inner.length && stack.length > 0) {
        const innerCh = inner[i];
        if (innerCh === "'" || innerCh === '"' || innerCh === "`") {
          i = skipQuotedAt(inner, i);
          continue;
        }
        if ("([{".includes(innerCh)) stack.push(pairs[innerCh]);
        else if (innerCh === stack[stack.length - 1]) stack.pop();
        i++;
      }
      stripped += "T";
      continue;
    }
    stripped += ch;
    i++;
  }
  const text = stripped.trim();
  if (!text) return false;
  if (!/^[\p{L}_$'"`{[(0-9-]/u.test(text)) return false;
  // Negative literal types (-1 | 2) are not subtraction.
  const withoutNegativeLiterals = text.replace(/-\d+(\.\d+)?/g, "0");
  if (/[+*/%!;-]/.test(withoutNegativeLiterals)) return false;
  // ? and : at the top level belong to a conditional type only
  // when an extends introduces them; otherwise this is a ternary
  // comparison chain wearing generic brackets.
  if (/[?:]/.test(text) && !/\bextends\b/.test(text)) return false;
  return true;
}

export interface ClassHeader {
  name?: string; // undefined for anonymous class expressions
  nameOffset: number; // offset of the name, or of the class keyword
  genericStart: number; // offset of < after the name, or -1
  genericEnd: number; // offset just past the matching >, or -1
  bodyBrace: number; // offset of the class body {, or -1
}

// Parse a class header in masked text at the class keyword:
// name (absent for anonymous expressions, where the next word is
// extends/implements, never the name), generic parameters with
// object/function constraints (class Repo<T extends { id: string }>
// and <T extends (x: string) => void>), then the heritage up to
// the body brace. Braces inside generic arguments, implements
// types, and parenthesized extends expressions (mixin({ ... }))
// are not the body.
export function parseClassHeader(masked: string, at: number): ClassHeader {
  let i = skipSpace(masked, at + "class".length);
  let name: string | undefined;
  let nameOffset = at;
  const nameMatch = masked.slice(i).match(/^[\p{L}_$][\p{L}\p{N}_$]*/u);
  if (nameMatch && nameMatch[0] !== "extends" && nameMatch[0] !== "implements") {
    name = nameMatch[0];
    nameOffset = i;
    i += name.length;
  }
  i = skipSpace(masked, i);
  let genericStart = -1;
  let genericEnd = -1;
  if (masked[i] === "<") {
    genericStart = i;
    genericEnd = matchingBracketMasked(masked, i) + 1;
    i = genericEnd;
  }
  let parenDepth = 0;
  let angleDepth = 0;
  let bodyBrace = -1;
  while (i < masked.length) {
    const ch = masked[i];
    if (masked.startsWith("=>", i)) { i += 2; continue; }
    if (ch === "(" || ch === "[") parenDepth++;
    else if (ch === ")" || ch === "]") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "<" && parenDepth === 0) angleDepth++;
    else if (ch === ">" && angleDepth > 0) angleDepth--;
    else if (ch === "{" && parenDepth === 0 && angleDepth === 0) {
      bodyBrace = i;
      break;
    } else if ((ch === ";" || ch === "}") && parenDepth === 0
      && angleDepth === 0) {
      break;
    }
    i++;
  }
  return { name, nameOffset, genericStart, genericEnd, bodyBrace };
}
