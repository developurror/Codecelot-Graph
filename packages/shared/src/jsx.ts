// Minimal JSX transform for the probe sandbox:
// <div className="card">{title}</div> becomes
// __jsx("div", { className: "card" }, title), so a component
// function returns a plain element object the probe can show.
// The scanner copies non-JSX verbatim (strings, templates,
// comments, regexes untouched); an element it cannot parse is
// left verbatim and the sandbox parse error stays honest.
// A < only starts an element in expression position, so a < b,
// foo<T>(x), and generics never transform.

const ENTITIES: Record<string, string> = {
  "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"',
  "&#39;": "'", "&apos;": "'", "&nbsp;": " ",
};

function decodeEntities(text: string): string {
  return text.replace(
    /&(?:amp|lt|gt|quot|apos|nbsp);|&#(\d+);|&#x([0-9a-fA-F]+);/g,
    (match, decimal: string, hex: string) => {
      if (decimal) return String.fromCodePoint(Number(decimal));
      if (hex) return String.fromCodePoint(parseInt(hex, 16));
      return ENTITIES[match] ?? match;
    });
}

// Index past a string/template/comment starting at i, or i itself.
function skipLiteral(src: string, i: number): number {
  const ch = src[i];
  if (ch === "'" || ch === '"') {
    i++;
    while (i < src.length && src[i] !== ch && src[i] !== "\n") {
      if (src[i] === "\\") i++;
      i++;
    }
    return Math.min(i + 1, src.length);
  }
  if (ch === "`") {
    i++;
    while (i < src.length) {
      if (src[i] === "\\") { i += 2; continue; }
      if (src[i] === "`") return i + 1;
      if (src.startsWith("${", i)) { i = skipBalanced(src, i + 1); continue; }
      i++;
    }
    return i;
  }
  if (ch === "/" && src[i + 1] === "/") {
    const end = src.indexOf("\n", i);
    return end === -1 ? src.length : end;
  }
  if (ch === "/" && src[i + 1] === "*") {
    const end = src.indexOf("*/", i + 2);
    return end === -1 ? src.length : end + 2;
  }
  return i;
}

// Index past a regex literal starting at i, or i itself. Only
// called in expression position, where / starts a regex.
function skipRegex(src: string, i: number): number {
  let j = i + 1;
  let inClass = false;
  while (j < src.length && src[j] !== "\n") {
    const ch = src[j];
    if (ch === "\\") { j += 2; continue; }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      j++;
      while (j < src.length && /[a-z]/i.test(src[j])) j++; // flags
      return j;
    }
    j++;
  }
  return i;
}

// src[open] is { ( or [: index past the matching close,
// literal-aware so braces in strings never count.
function skipBalanced(src: string, open: number): number {
  const pairs: Record<string, string> = { "{": "}", "(": ")", "[": "]" };
  const close = pairs[src[open]];
  let depth = 0;
  let i = open;
  while (i < src.length) {
    const skipped = skipLiteral(src, i);
    if (skipped > i) { i = skipped; continue; }
    if (src[i] === src[open]) depth++;
    else if (src[i] === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return i;
}

interface ParsedElement {
  code: string;
  end: number; // index just past the element
}

// Parse one JSX element at start (src[start] is <). Null when the
// shape is not an element we understand.
function parseElement(src: string, start: number): ParsedElement | null {
  let i = start + 1;
  let tag = "";
  if (src[i] === ">") {
    tag = "__fragment";
    i++;
  } else {
    const match = src.slice(i).match(/^[A-Za-z][\w$-]*(?:\.[A-Za-z][\w$]*)*/);
    if (!match) return null;
    tag = match[0];
    i += match[0].length;
  }
  const props: string[] = [];
  let selfClosing = false;
  if (tag !== "__fragment") {
    for (;;) {
      while (i < src.length && /\s/.test(src[i])) i++;
      if (src.startsWith("/>", i)) { selfClosing = true; i += 2; break; }
      if (src[i] === ">") { i++; break; }
      if (i >= src.length) return null;
      if (src[i] === "{") {
        const end = skipBalanced(src, i);
        const inner = src.slice(i + 1, end - 1).trim();
        if (!inner.startsWith("...")) return null;
        props.push(`...(${transformJsx(inner.slice(3))})`);
        i = end;
        continue;
      }
      const name = src.slice(i).match(/^[A-Za-z_$][\w$-]*(?::[A-Za-z_$][\w$-]*)?/);
      if (!name) return null;
      i += name[0].length;
      const key = /^[A-Za-z_$][\w$]*$/.test(name[0])
        ? name[0] : JSON.stringify(name[0]);
      while (i < src.length && /\s/.test(src[i])) i++;
      if (src[i] !== "=") { props.push(`${key}: true`); continue; }
      i++;
      while (i < src.length && /\s/.test(src[i])) i++;
      if (src[i] === '"' || src[i] === "'") {
        const end = skipLiteral(src, i);
        props.push(
          `${key}: ${JSON.stringify(decodeEntities(src.slice(i + 1, end - 1)))}`);
        i = end;
      } else if (src[i] === "{") {
        const end = skipBalanced(src, i);
        props.push(`${key}: (${transformJsx(src.slice(i + 1, end - 1))})`);
        i = end;
      } else {
        return null;
      }
    }
  }
  const children: string[] = [];
  if (!selfClosing) {
    for (;;) {
      if (i >= src.length) return null;
      if (src.startsWith("</", i)) {
        const close = src.slice(i)
          .match(/^<\/([A-Za-z][\w$-]*(?:\.[A-Za-z][\w$]*)?)?\s*>/);
        if (!close) return null;
        if ((close[1] ?? "__fragment") !== tag) return null;
        i += close[0].length;
        break;
      }
      if (src[i] === "{") {
        const end = skipBalanced(src, i);
        const inner = src.slice(i + 1, end - 1);
        if (!/^\s*\/\*/.test(inner)) {
          const trimmed = inner.trim();
          children.push(trimmed.startsWith("...")
            ? `...(${transformJsx(trimmed.slice(3))})`
            : `(${transformJsx(inner)})`);
        }
        i = end;
        continue;
      }
      if (src[i] === "<") {
        const nested = parseElement(src, i);
        if (!nested) return null;
        children.push(nested.code);
        i = nested.end;
        continue;
      }
      let j = i;
      while (j < src.length && src[j] !== "<" && src[j] !== "{") j++;
      const text = decodeEntities(src.slice(i, j))
        .split("\n").map((part) => part.trim()).filter(Boolean).join(" ");
      if (text) children.push(JSON.stringify(text));
      i = j;
    }
  }
  const type = tag === "__fragment"
    ? JSON.stringify("__fragment")
    : /^[a-z]/.test(tag) && !tag.includes(".")
      ? JSON.stringify(tag)
      : tag;
  const propsCode = props.length ? `{ ${props.join(", ")} }` : "null";
  return {
    code: `__jsx(${type}, ${propsCode}` +
      `${children.length ? `, ${children.join(", ")}` : ""})`,
    end: i,
  };
}

const EXPR_KEYWORDS = new Set([
  "return", "case", "typeof", "void", "delete", "in", "of",
  "instanceof", "yield", "await", "else", "do",
]);

// Transform every JSX element in expression position.
export function transformJsx(src: string): string {
  let out = "";
  let i = 0;
  let prev = ""; // last significant token text
  const exprPosition = () => prev === "" || EXPR_KEYWORDS.has(prev)
    || "(,=:[?!&|;{}+-*%~^".includes(prev) || prev === "=>";
  while (i < src.length) {
    const skipped = skipLiteral(src, i);
    if (skipped > i) {
      out += src.slice(i, skipped);
      prev = "literal";
      i = skipped;
      continue;
    }
    const ch = src[i];
    if (ch === "/" && exprPosition() && src[i + 1] !== "/" && src[i + 1] !== "*") {
      const regexEnd = skipRegex(src, i);
      if (regexEnd > i) {
        out += src.slice(i, regexEnd);
        prev = "literal";
        i = regexEnd;
        continue;
      }
    }
    if (ch === "<" && /[A-Za-z>]/.test(src[i + 1] ?? "") && exprPosition()) {
      const parsed = parseElement(src, i);
      if (parsed) {
        out += parsed.code;
        prev = ")";
        i = parsed.end;
        continue;
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < src.length && /[\w$]/.test(src[j])) j++;
      out += src.slice(i, j);
      prev = src.slice(i, j);
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < src.length && /[\w.]/.test(src[j])) j++;
      out += src.slice(i, j);
      prev = "0";
      i = j;
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) prev = prev === "=" && ch === ">" ? "=>" : ch;
    i++;
  }
  return out;
}
