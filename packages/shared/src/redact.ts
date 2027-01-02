// Secret redaction for text that reaches toasts, notes, stderr
// excerpts, commands, and URLs. Two layers: names that look like
// secrets (password, pwd, jwt, accessKey, dsn, headers, ...), and
// value shapes that are secrets wherever they appear (Bearer
// tokens, URL credentials, connection strings, password=...).
// Redaction replaces the value, keeps the shape readable.

export const REDACTED = "[redacted]";

// Secret-bearing name words. Names split on camelCase and
// separators first, so author/authenticator stay clean while
// authToken, access_key, and accessKey all hit.
const SECRET_NAME_WORDS = new Set([
  "password", "passwd", "pwd", "secret", "token", "jwt",
  "auth", "authorization", "cookie", "session", "credential",
  "credentials", "dsn", "header", "headers", "private",
]);
const SECRET_NAME_COMPOUNDS = [
  "apikey", "accesskey", "privatekey", "clientsecret",
  "connectionstring", "signingkey", "encryptionkey",
];

// True when a variable/field/header name looks secret-bearing.
export function isSecretName(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (words.some((word) => SECRET_NAME_WORDS.has(word))) return true;
  const joined = words.join("");
  return SECRET_NAME_COMPOUNDS.some((part) => joined.includes(part));
}

// Query/fragment parameter names whose values are secrets.
const SECRET_PARAM_EXTRA = new Set(["key", "sig", "signature"]);

function isSecretParam(name: string): boolean {
  return isSecretName(name) || SECRET_PARAM_EXTRA.has(name.toLowerCase());
}

// Redact secrets inside free text: commands, stderr, URLs,
// connection strings, header dumps, error messages.
export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  // Authorization schemes: Bearer/Basic/Digest <value>.
  out = out.replace(
    /\b(Bearer|Basic|Digest|Token)\s+[A-Za-z0-9._~+/=-]{4,}/gi,
    `$1 ${REDACTED}`);
  // URL credentials: scheme://user:pass@host (also connection
  // strings postgres://, mongodb://, redis://, amqp://, ...).
  out = out.replace(
    /([a-z][a-z0-9+.-]*:\/\/[^\s/@:]+):([^\s/@]+)@/gi,
    `$1:${REDACTED}@`);
  // URL query/fragment secret params: ?token=...&x=1, #access_token=...
  out = out.replace(
    /([?&#][A-Za-z0-9._~-]+)=([^&\s#]+)/g,
    (match, name: string) =>
      isSecretParam(name.slice(1)) ? `${name}=${REDACTED}` : match);
  // key=value / key: value pairs with secret names, quoted or not:
  // password=hunter2, "apiKey": "abc", PWD: xyz, --token abc.
  out = out.replace(
    /(["']?)([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|jwt|api[-_]?key|access[-_]?key|private[-_]?key|auth(?!or)|authorization|cookie|session|credential|dsn|connection[-_]?string|client[-_]?secret)[A-Za-z0-9_.-]*)\1(\s*[:=]\s*)(["']?)([^\s"',;}\]]+)\4/gi,
    (_match, quote: string, name: string, sep: string,
      valueQuote: string) =>
      `${quote}${name}${quote}${sep}${valueQuote}${REDACTED}${valueQuote}`);
  // CLI flags: --password hunter2, --token=abc handled above,
  // -password hunter2.
  out = out.replace(
    /(--?[A-Za-z0-9-]*(?:password|passwd|pwd|secret|token|api[-_]?key|access[-_]?key|auth(?!or))[A-Za-z0-9-]*\s+)([^\s]+)/gi,
    `$1${REDACTED}`);
  // Header lines: Authorization: ..., Cookie: ..., X-Api-Key: ...
  out = out.replace(
    /^([ \t]*(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:)[^\n]*$/gim,
    `$1 ${REDACTED}`);
  // JWT shape anywhere: three base64url segments, header starts eyJ.
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g,
    REDACTED);
  // Connection-string key pairs without a scheme:
  // Server=x;Password=y; / host=x password=y (libpq style).
  out = out.replace(
    /\b(password|passwd|pwd)\s*=\s*('[^']*'|"[^"]*"|[^\s;]+)/gi,
    `$1=${REDACTED}`);
  return out;
}

// Redact one tracked value by shape; secret names are dropped by
// the caller (sanitizeTrackedValues), this cleans the value text.
export function redactValueText(text: string): string {
  return redactSecrets(text);
}
