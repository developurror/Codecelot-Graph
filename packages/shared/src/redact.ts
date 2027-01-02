// Secret redaction for text that reaches toasts, notes, stderr
// excerpts, commands, and URLs. Two layers: names that look like
// secrets (password, pwd, jwt, accessKey, dsn, headers, ...), and
// value shapes that are secrets wherever they appear (Bearer
// tokens, URL credentials, connection strings, password=hunter2).
// Redaction replaces the value, keeps the shape readable.
//
// Every pattern here runs on text other code produced (stderr,
// tracked values, error messages), so the input is untrusted in
// size as well as content: redactSecrets bounds the text it
// scans, and every quantifier that could backtrack across a long
// run of word characters is length-bounded. A 100k run of "a"
// used to take minutes (the secret-name pattern retried at every
// offset); it is linear now.

export const REDACTED = "[redacted]";

// Longest text redactSecrets scans. Everything past the bound is
// dropped with an ellipsis, never printed unredacted: callers
// show notes, toasts, and excerpts, and none of them needs more
// than this. The bound is also the backstop that keeps every
// pattern's worst case small.
export const REDACT_MAX_CHARS = 16384;

// Secret-bearing name words. Names split on camelCase and
// separators first, so author/authenticator stay clean while
// authToken, access_key, and accessKey all hit. Short words
// (otp, pin, cvv, sid) only hit as whole words: shipping and
// opinion stay clean, userPin and pin_code hit.
const SECRET_NAME_WORDS = new Set([
  "password", "passwd", "pwd", "pass", "passphrase", "secret",
  "token", "jwt", "auth", "authorization", "authentication",
  "cookie", "session", "credential", "credentials", "dsn",
  "header", "headers", "private", "signing", "encryption",
  "bearer", "otp", "pin", "cvv", "cvc", "sid",
]);
const SECRET_NAME_COMPOUNDS = [
  "apikey", "accesskey", "privatekey", "clientsecret",
  "connectionstring", "signingkey", "encryptionkey", "masterkey",
];

// True when a variable/field/header name looks secret-bearing.
export function isSecretName(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  // Trailing digits do not disguise a name: password0, token2.
  if (words.some((word) =>
    SECRET_NAME_WORDS.has(word.replace(/[0-9]+$/, "")))) return true;
  const joined = words.join("");
  return SECRET_NAME_COMPOUNDS.some((part) => joined.includes(part));
}

// Query/fragment parameter names whose values are secrets.
const SECRET_PARAM_EXTRA = new Set([
  "key", "sig", "signature", "code", "otp",
]);

function isSecretParam(name: string): boolean {
  return isSecretName(name) || SECRET_PARAM_EXTRA.has(name.toLowerCase());
}

// Secret name inside key=value text. The prefix/suffix runs are
// bounded (64 chars) so a long word with no keyword in it fails
// in bounded time at every offset instead of backtracking to
// the end of the text. A name longer than the bound still
// matches starting inside itself, so the value is redacted.
const SECRET_NAME_PATTERN =
  "[A-Za-z0-9_.-]{0,64}(?:password|passwd|pwd|passphrase|secret|" +
  "token|jwt|api[-_]?key|access[-_]?key|private[-_]?key|" +
  "master[-_]?key|signing|encryption|bearer|" +
  "auth(?!or)|authorization|authentication|cookie|session|" +
  "credential|dsn|connection[-_]?string|client[-_]?secret)" +
  "[A-Za-z0-9_.-]{0,64}";

// Short secret names (otp, pin, cvv, cvc, sid, pass) need word
// boundaries or shipping/opinion/passage would redact. Case is
// spelled out instead of the i flag so the camelCase suffix
// check ([A-Z]...) stays case-sensitive: userPin, pinCode,
// pin_code, my-pin, cvv2, and --pin all hit; shipping does not.
const SHORT_SECRET_NAME_PATTERN =
  "(?:[A-Za-z0-9]{1,32}[-_.]|[a-z]{1,32}(?=[A-Z])|" +
  "[A-Z][a-z]{1,31}(?=[A-Z]))?" +
  "(?:[Oo][Tt][Pp]|[Pp][Ii][Nn]|[Cc][Vv][Vv]|[Cc][Vv][Cc]|" +
  "[Ss][Ii][Dd]|[Pp][Aa][Ss][Ss])" +
  "(?:[-_.][A-Za-z0-9_.-]{0,32}|[A-Z][A-Za-z0-9_.-]{0,32}|[0-9]{1,4})?";

// Quoted value after a secret name: bounded length, and an
// unterminated quote at end of input still redacts to the end
// (fail closed when the bound above cut the text mid-value).
// The bound matches REDACT_MAX_CHARS: a quoted secret longer
// than a smaller cap would leak past it, and the input bound
// already keeps the scan linear.
const QUOTED_VALUE = "(?:(?!\\4)[^\\n]){0,16384}(?:\\4|$)";

// key=value / key: value pairs for one name pattern, quoted
// values first so a passphrase with spaces goes whole.
function redactNamedValues(
  out: string, namePattern: string, flags = "gi",
): string {
  out = out.replace(
    new RegExp(
      "([\"']?)(" + namePattern + ")\\1" +
      "(\\s*[:=]\\s*)([\"'])" + QUOTED_VALUE,
      flags),
    (_match, quote: string, name: string, sep: string,
      valueQuote: string) =>
      `${quote}${name}${quote}${sep}${valueQuote}` +
      `${REDACTED}${valueQuote}`);
  out = out.replace(
    new RegExp(
      "([\"']?)(" + namePattern + ")\\1" +
      "(\\s*[:=]\\s*)" +
      // An already-redacted value (query/connect.sid pass ran
      // first) is left alone instead of gaining a second "]".
      "(?!\\[redacted\\](?=$|[\\s,;}\\]&]))([^\\s\"',;}\\]]+)",
      flags),
    (_match, quote: string, name: string, sep: string) =>
      `${quote}${name}${quote}${sep}${REDACTED}`);
  return out;
}

// Redact secrets inside free text: commands, stderr, URLs,
// connection strings, header dumps, error messages.
export function redactSecrets(text: string): string {
  if (!text) return text;
  const truncated = text.length > REDACT_MAX_CHARS;
  let out = truncated ? text.slice(0, REDACT_MAX_CHARS) : text;
  // PEM blocks (private keys especially): the whole block goes,
  // including a truncated block that never reaches its END line.
  // The label run is bounded so repeated BEGIN markers cannot
  // backtrack across the text.
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]{0,64}-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,64}-----|$)/g,
    REDACTED);
  // Bare provider tokens wherever they appear. Lengths are
  // bounded above as well as below: an unbounded segment after
  // a repeated prefix (eyJeyJeyJ...) backtracks quadratically.
  out = out.replace(
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,255}\b/g, REDACTED);
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,255}\b/g, REDACTED);
  out = out.replace(/\bglpat-[A-Za-z0-9_-]{16,255}\b/g, REDACTED);
  out = out.replace(/\bnpm_[A-Za-z0-9]{20,255}\b/g, REDACTED);
  out = out.replace(/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,255}\b/g,
    REDACTED);
  // Stripe secret/restricted keys (pk_ publishable keys stay).
  out = out.replace(
    /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,255}\b/g, REDACTED);
  // SendGrid API keys: SG.<id>.<secret>.
  out = out.replace(
    /\bSG\.[A-Za-z0-9_-]{16,64}\.[A-Za-z0-9_-]{16,128}\b/g, REDACTED);
  // Google API keys and OAuth access tokens.
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,64}\b/g, REDACTED);
  out = out.replace(/\bya29\.[0-9A-Za-z_-]{16,512}\b/g, REDACTED);
  out = out.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED);
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,255}\b/g, REDACTED);
  // Webhook URLs carry their credential in the path: Discord,
  // Slack, and the generic /webhook/<token> shape. Host and
  // path-segment runs are bounded against backtracking.
  out = out.replace(
    /(https?:\/\/[A-Za-z0-9.-]{1,255}(?::[0-9]{1,5})?\/api\/webhooks\/[0-9]{1,32}\/)[A-Za-z0-9._~-]{8,255}/gi,
    `$1${REDACTED}`);
  out = out.replace(
    /(https?:\/\/hooks\.slack\.com\/services\/)[A-Za-z0-9/]{16,255}/gi,
    `$1${REDACTED}`);
  out = out.replace(
    /(https?:\/\/[A-Za-z0-9.-]{1,255}(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~-]{1,64}){0,4}\/webhooks?\/)[A-Za-z0-9._~-]{16,255}/gi,
    `$1${REDACTED}`);
  // Authorization schemes: Bearer/Basic/Digest <value>.
  out = out.replace(
    /\b(Bearer|Basic|Digest|Token)\s+[A-Za-z0-9._~+/=-]{4,}/gi,
    `$1 ${REDACTED}`);
  // URL credentials: scheme://user:pass@host (also connection
  // strings postgres://, mongodb://, redis://, amqp://, ...).
  // The scheme run is bounded: an unbounded scheme retries the
  // whole tail at every offset of a long word before "://".
  out = out.replace(
    /([a-z][a-z0-9+.-]{0,31}:\/\/[^\s/@:]*):([^\s/@]+)@/gi,
    `$1:${REDACTED}@`);
  // Token-only userinfo: https://<token>@host (no colon). A lone
  // userinfo segment in a URL we print is treated as a credential;
  // the host and path stay readable.
  out = out.replace(
    /([a-z][a-z0-9+.-]{0,31}:\/\/)([^\s/@:]+)@/gi,
    `$1${REDACTED}@`);
  if (truncated) {
    // The bound may have cut a credential before its "@": a
    // dangling scheme://user:partial at the end fails closed.
    out = out.replace(
      /([a-z][a-z0-9+.-]{0,31}:\/\/[^\s/@:]*):([^\s/@]+)$/i,
      `$1:${REDACTED}`);
  }
  // Express session cookie wherever it appears (a Cookie header
  // line is redacted whole below; this covers bare dumps).
  out = out.replace(
    /\bconnect\.sid\s*=\s*[^\s;,]+/gi, `connect.sid=${REDACTED}`);
  // URL query/fragment secret params: ?token=abc&x=1 and
  // #access_token=abc. The name run is bounded (backtracking).
  out = out.replace(
    /([?&#][A-Za-z0-9._~-]{1,128})=([^&\s#]+)/g,
    (match, name: string) =>
      isSecretParam(name.slice(1)) ? `${name}=${REDACTED}` : match);
  // key=value / key: value pairs with secret names:
  // password="a b c", "apiKey": "a b c", otp=123456.
  out = redactNamedValues(out, SECRET_NAME_PATTERN);
  // Case-sensitive: the i flag would let the camelCase suffix
  // check match lowercase, and shipping would redact as ship+pin.
  out = redactNamedValues(
    out, "(?<![A-Za-z0-9_.-])(?:--?)?" + SHORT_SECRET_NAME_PATTERN,
    "g");
  // CLI flags: --password hunter2, --pass hunter2, --otp 123456
  // (the --token=abc form is covered by the named-value pass).
  // Quoted values go whole. Flag name runs are bounded like
  // the secret-name pattern.
  const flagName =
    "--?[A-Za-z0-9-]{0,64}(?:password|passwd|pwd|passphrase|" +
    "secret|token|api[-_]?key|access[-_]?key|master[-_]?key|" +
    "signing|encryption|bearer|auth(?!or)|authentication)" +
    "[A-Za-z0-9-]{0,64}";
  const shortFlagName =
    "--?(?:pass|otp|pin|cvv|cvc|sid)(?![A-Za-z0-9-])";
  for (const name of [flagName, shortFlagName]) {
    out = out.replace(
      new RegExp(
        "(" + name + "\\s+)([\"'])(?:(?!\\2)[^\\n]){0,16384}(?:\\2|$)",
        "gi"),
      (_match, flag: string, valueQuote: string) =>
        `${flag}${valueQuote}${REDACTED}${valueQuote}`);
    out = out.replace(
      new RegExp("(" + name + "\\s+)([^\\s]+)", "gi"),
      `$1${REDACTED}`);
  }
  // Header lines: Authorization: ..., Cookie: ..., X-Api-Key: ...
  out = out.replace(
    /^([ \t]*(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:)[^\n]*$/gim,
    `$1 ${REDACTED}`);
  // JWT shape anywhere: three base64url segments, header starts
  // eyJ. Segment bounds keep repeated eyJ prefixes linear.
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{4,4096}\.[A-Za-z0-9_-]{4,1024}\b/g,
    REDACTED);
  // Connection-string key pairs without a scheme:
  // Server=x;Password=hunter2; / host=x password=hunter2 (libpq).
  out = out.replace(
    /\b(password|passwd|pwd|pass)\s*=\s*('[^']*'|"[^"]*"|[^\s;]+)/gi,
    `$1=${REDACTED}`);
  return truncated ? `${out}…` : out;
}

// Redact one tracked value by shape; secret names are dropped by
// the caller (sanitizeTrackedValues), this cleans the value text.
export function redactValueText(text: string): string {
  return redactSecrets(text);
}
