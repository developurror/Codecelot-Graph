// Pure logic for the live runner: finding a compose file, reading
// its services with a minimal indentation parser, generating a
// temporary inspector override, detecting package.json scripts,
// and building NODE_OPTIONS. No docker, fs, or vscode here, so
// tests cover it without a daemon. The extension host does the
// actual spawning; the user's compose file is never modified.

export const COMPOSE_FILENAMES = [
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
];

// First compose filename present in a directory listing.
export function findComposeFile(names: string[]): string | undefined {
  return COMPOSE_FILENAMES.find((name) => names.includes(name));
}

export interface ComposeBuild {
  context?: string;
  dockerfile?: string;
  target?: string;
}

export interface ComposeService {
  name: string;
  image?: string;
  command?: string;
  entrypoint?: string;
  build?: ComposeBuild;
  // Existing NODE_OPTIONS from the service environment, if any.
  nodeOptions?: string;
}

// Strip a trailing " # comment" from an unquoted YAML value.
// A # inside quotes or glued to the value (a#b) stays.
function stripYamlComment(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0];
    for (let i = 1; i < trimmed.length; i++) {
      if (quote === '"' && trimmed[i] === "\\") i++;
      else if (trimmed[i] === quote) {
        if (quote === "'" && trimmed[i + 1] === "'") i++;
        else {
          const rest = trimmed.slice(i + 1).trim();
          // "true": is a quoted key, not a quoted value with a
          // comment; only a # rest is a comment to strip.
          return rest === "" || rest.startsWith("#")
            ? trimmed.slice(0, i + 1) : trimmed;
        }
      }
    }
    return trimmed;
  }
  const at = trimmed.search(/\s+#/);
  return at === -1 ? trimmed : trimmed.slice(0, at).trimEnd();
}

function unquote(text: string): string {
  const trimmed = stripYamlComment(text);
  if (trimmed.startsWith('"') && trimmed.endsWith('"')
    && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === "string") return parsed;
    } catch { /* fall through to the plain slice */ }
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")
    && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

// Split a YAML flow body on top-level commas, respecting
// quotes and nested flow collections: {a: 1, b: {c: 2}}, [x, y].
function splitFlowParts(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      if (quote === '"' && ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

// NODE_OPTIONS out of a flow environment value:
// {NODE_OPTIONS: "--max=512", PORT: "3000"} or
// [NODE_OPTIONS=--max=512, PORT=3000].
function flowEnvironmentNodeOptions(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return undefined;
  }
  const body = trimmed.slice(1, trimmed.lastIndexOf(
    trimmed.startsWith("{") ? "}" : "]"));
  for (const part of splitFlowParts(body)) {
    // Quoted forms: {"NODE_OPTIONS": "..."}, ['NODE_OPTIONS=...'].
    const map = part.match(/^["']?NODE_OPTIONS["']?\s*:\s*(.*)$/);
    if (map) return unquote(map[1]);
    const list = unquote(part).match(/^NODE_OPTIONS=(.*)$/);
    if (list) return unquote(list[1]);
  }
  return undefined;
}

// True when a flow value's brackets balance (quotes aside), so
// a multi-line flow environment can be accumulated first.
function flowBalanced(value: string): boolean {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote) {
      if (quote === '"' && ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") depth--;
  }
  return depth <= 0;
}

// Minimal compose reader: service names under the top-level
// `services:` key, plus each service's image, command/entrypoint
// (string, list, or flow list form), build context/dockerfile/
// target (string, map, or flow form; build.args never overwrites
// them), and NODE_OPTIONS environment entry (list, map, or flow
// form). Any consistent indent works (2, 3, 4 spaces): the
// service indent and each service's property indent are read
// from the file, never assumed. Trailing comments on structural
// lines (services: # our apps) are ignored. It is not a YAML
// parser and does not try to be one.
export function parseComposeServices(text: string): ComposeService[] {
  // A UTF-8 BOM before "services:" is not indentation.
  text = text.replace(/^\uFEFF/, "");
  const services: ComposeService[] = [];
  let inServices = false;
  let current: ComposeService | undefined;
  let serviceIndent = -1;
  let propertyIndent = -1;
  let section: "environment" | "command" | "entrypoint" | "build"
    | undefined;
  let sectionChildIndent = -1;
  let flowBuffer: string | undefined;
  const lines = text.split(/\r\n|\r|\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex].replace(/\t/g, "  ");
    if (flowBuffer !== undefined) {
      flowBuffer += ` ${line.trim()}`;
      if (flowBalanced(flowBuffer)) {
        if (current) {
          const value = flowEnvironmentNodeOptions(flowBuffer);
          if (value !== undefined) current.nodeOptions = value;
        }
        flowBuffer = undefined;
      }
      continue;
    }
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const content = line.trim();
    if (indent === 0) {
      inServices = stripYamlComment(content) === "services:";
      current = undefined;
      serviceIndent = -1;
      propertyIndent = -1;
      section = undefined;
      continue;
    }
    if (!inServices) continue;
    if (serviceIndent === -1) serviceIndent = indent;
    if (indent === serviceIndent) {
      const nameLine = stripYamlComment(content);
      const name = nameLine
        .match(/^(?:"([^"]+)"|'([^']+)'|([^'":\s][^'":]*?)):\s*(?:\{\})?$/) ;
      const rawName = name?.[1] ?? name?.[2] ?? name?.[3];
      current = rawName ? { name: unquote(rawName.trim()) } : undefined;
      if (current) services.push(current);
      propertyIndent = -1;
      section = undefined;
      sectionChildIndent = -1;
      continue;
    }
    if (!current || indent < serviceIndent) continue;
    if (propertyIndent === -1) propertyIndent = indent;
    // Indentless sequences: list items at the property indent
    // still belong to the open section.
    const isListItem = content === "-" || content.startsWith("- ");
    if (indent === propertyIndent && !(isListItem && section
      && section !== "build")) {
      section = undefined;
      sectionChildIndent = -1;
      const property = content.match(
        /^["']?([A-Za-z0-9_-]+)["']?:(?:\s+(.*))?$/);
      if (!property) continue;
      const key = property[1];
      const value = property[2] === undefined
        ? undefined : stripYamlComment(property[2]);
      if (key === "image" && value) current.image = unquote(value);
      else if (key === "command" || key === "entrypoint") {
        if (value) {
          const joined = value.startsWith("[")
            ? splitFlowParts(value.slice(1, value.lastIndexOf("]")))
              .map(unquote).join(" ")
            : unquote(value);
          if (key === "command") current.command = joined;
          else current.entrypoint = joined;
        } else {
          section = key;
        }
      } else if (key === "environment") {
        if (value) {
          if (flowBalanced(value)) {
            const found = flowEnvironmentNodeOptions(value);
            if (found !== undefined) current.nodeOptions = found;
          } else {
            flowBuffer = value;
          }
        } else {
          section = "environment";
        }
      } else if (key === "build") {
        if (value && value.startsWith("{")) {
          current.build = {};
          const body = value.slice(1, value.lastIndexOf("}"));
          for (const part of splitFlowParts(body)) {
            const field = part.match(
              /^(context|dockerfile|target)\s*:\s*(.*)$/);
            if (field) {
              current.build[field[1] as keyof ComposeBuild] =
                unquote(field[2]);
            }
          }
        } else if (value) {
          current.build = { context: unquote(value) };
        } else {
          current.build = {};
          section = "build";
        }
      }
      continue;
    }
    if (!section || indent < propertyIndent) continue;
    if (sectionChildIndent === -1 && indent > propertyIndent) {
      sectionChildIndent = indent;
    }
    if (section === "build") {
      // Only direct build children count: build.args entries
      // named context/dockerfile/target are build arguments,
      // not the build fields, and must not overwrite them.
      if (indent !== sectionChildIndent) continue;
      current.build ??= {};
      const field = content.match(
        /^(context|dockerfile|target):(?:\s+(.*))?$/);
      if (field && field[2] !== undefined) {
        current.build[field[1] as keyof ComposeBuild] =
          unquote(stripYamlComment(field[2]));
      }
      continue;
    }
    if (section === "command" || section === "entrypoint") {
      if (!isListItem) continue;
      const part = unquote(content.replace(/^-\s*/, ""));
      if (section === "command") {
        current.command = current.command
          ? `${current.command} ${part}` : part;
      } else {
        current.entrypoint = current.entrypoint
          ? `${current.entrypoint} ${part}` : part;
      }
      continue;
    }
    // environment children: list or map form, direct children
    // only (indentless list items sit at the property indent).
    if (indent !== sectionChildIndent && !isListItem) continue;
    // List, map, and quoted forms of both:
    // - NODE_OPTIONS=..., - "NODE_OPTIONS=...",
    // NODE_OPTIONS: ..., "NODE_OPTIONS": "...".
    const listItem = isListItem
      ? unquote(content.replace(/^-\s*/, "")) : undefined;
    const listForm = listItem?.match(/^NODE_OPTIONS=(.*)$/)?.[1];
    const mapForm = content.match(
      /^["']?NODE_OPTIONS["']?:\s*(.*)$/)?.[1];
    const value = listForm ?? mapForm;
    if (value !== undefined) current.nodeOptions = unquote(value);
  }
  return services;
}

export type NodeServiceStatus = "node" | "unknown" | "non-node";

export interface NodeServiceClassification {
  status: NodeServiceStatus;
  reason: string;
  warning?: string;
}

const KNOWN_NON_NODE_IMAGES = new Set([
  "postgres", "postgresql", "mysql", "mariadb", "mongo", "mongodb",
  "redis", "nginx", "httpd", "apache", "rabbitmq", "elasticsearch",
  "opensearch", "memcached", "cassandra", "kafka", "zookeeper",
  "traefik", "caddy", "haproxy", "python", "ruby", "php", "golang",
  "rust", "java", "openjdk", "eclipse-temurin", "dotnet", "aspnet",
  "bun", "deno", "busybox",
]);

const KNOWN_NON_NODE_COMMANDS = new Set([
  "nginx", "httpd", "apache2", "postgres", "mysqld", "mariadbd",
  "mongod", "redis-server", "python", "python3", "ruby", "php",
  "java", "dotnet", "gunicorn", "uvicorn", "rails", "bundle",
  "cargo", "go", "bun", "deno",
]);

function imageBasename(image: string): string {
  const withoutDigest = image.trim().toLowerCase().split("@")[0];
  const last = withoutDigest.split("/").pop() ?? "";
  return last.split(":")[0];
}

function isNodeImage(image: string | undefined): boolean {
  if (!image) return false;
  const base = imageBasename(image);
  return base === "node" || base === "nodejs";
}

function isKnownNonNodeImage(image: string | undefined): boolean {
  return !!image && KNOWN_NON_NODE_IMAGES.has(imageBasename(image));
}

// First meaningful command token, skipping env assignments and
// simple shell wrappers. Exec-form JSON arrives here already
// flattened by the compose/Dockerfile readers.
function commandHead(command: string | undefined): string {
  let text = (command ?? "").trim().toLowerCase();
  text = text.replace(/^\[\s*/, "").replace(/\s*\]$/, "");
  text = text.replace(/["']/g, " ");
  for (;;) {
    const next = text
      .replace(/^[a-z_][a-z0-9_]*=\S+\s+/, "")
      .replace(/^(exec|command)\s+/, "")
      .replace(/^(sh|bash|ash)\s+-c\s+/, "")
      .trimStart();
    if (next === text) break;
    text = next;
  }
  const first = text.split(/\s+/)[0] ?? "";
  return first.split("/").pop() ?? first;
}

function isNodeCommand(command: string | undefined): boolean {
  if (!command?.trim()) return false;
  const head = commandHead(command);
  if (["node", "nodemon", "tsx", "ts-node", "npm", "yarn", "pnpm",
    "npx"].includes(head)) return true;
  return /\bnode(?:\.exe)?\s+\S+\.(mjs|cjs|js|ts)\b/i.test(command);
}

function isKnownNonNodeCommand(command: string | undefined): boolean {
  return KNOWN_NON_NODE_COMMANDS.has(commandHead(command));
}

interface DockerfileStage {
  alias?: string;
  from: string;
  commands: string[];
}

function expandDockerArg(
  value: string, args: Map<string, string>,
): string {
  return value
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
      (_match, name: string, fallback: string | undefined) =>
        args.get(name) ?? fallback ?? "")
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g,
      (_match, name: string) => args.get(name) ?? "");
}

function parseDockerfile(text: string): DockerfileStage[] {
  const args = new Map<string, string>();
  const stages: DockerfileStage[] = [];
  let current: DockerfileStage | undefined;
  const logicalLines: string[] = [];
  let pending = "";
  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    if (!pending && (!line || line.startsWith("#"))) continue;
    const continued = line.endsWith("\\");
    pending += (pending ? " " : "") + (continued
      ? line.slice(0, -1).trim() : line);
    if (!continued) {
      logicalLines.push(pending);
      pending = "";
    }
  }
  if (pending) logicalLines.push(pending);

  for (const line of logicalLines) {
    const arg = line.match(/^ARG\s+([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$/i);
    if (arg && arg[2] !== undefined) {
      args.set(arg[1], unquote(arg[2].trim()));
      continue;
    }
    const from = line.match(/^FROM\s+(.+)$/i)?.[1];
    if (from) {
      const tokens = from.split(/\s+/).filter((token) =>
        token && !token.startsWith("--"));
      const image = expandDockerArg(tokens[0] ?? "", args);
      const asAt = tokens.findIndex((token) =>
        token.toLowerCase() === "as");
      current = {
        from: image,
        alias: asAt >= 0 ? tokens[asAt + 1] : undefined,
        commands: [],
      };
      stages.push(current);
      continue;
    }
    const command = line.match(/^(?:CMD|ENTRYPOINT)\s+(.+)$/i)?.[1];
    if (command && current) {
      let value = command.trim();
      if (value.startsWith("[")) {
        try {
          const parsed = JSON.parse(value) as unknown;
          if (Array.isArray(parsed)) {
            value = parsed.map(String).join(" ");
          }
        } catch {
          // Keep the raw text; commandHead can still read it.
        }
      }
      current.commands.push(expandDockerArg(value, args));
    }
  }
  return stages;
}

function classifyDockerfile(
  text: string, target: string | undefined,
): NodeServiceClassification {
  const stages = parseDockerfile(text);
  if (stages.length === 0) {
    return { status: "unknown", reason: "Dockerfile has no FROM stage" };
  }
  const selected = (target
    ? stages.find((stage) =>
      stage.alias?.toLowerCase() === target.toLowerCase())
    : undefined) ?? stages[stages.length - 1];

  const inspectStage = (
    stage: DockerfileStage, seen: Set<DockerfileStage>,
  ): NodeServiceClassification => {
    if (seen.has(stage)) {
      return { status: "unknown", reason: "Dockerfile stage cycle" };
    }
    seen.add(stage);
    if (stage.commands.some(isNodeCommand)) {
      return {
        status: "node",
        reason: "Dockerfile CMD/ENTRYPOINT runs Node",
      };
    }
    if (isNodeImage(stage.from)) {
      return {
        status: "node",
        reason: `Dockerfile final stage is based on ${stage.from}`,
      };
    }
    const baseStage = stages.find((candidate) =>
      candidate.alias?.toLowerCase() === stage.from.toLowerCase());
    if (baseStage && baseStage !== stage) {
      const inherited = inspectStage(baseStage, seen);
      if (inherited.status === "node") return inherited;
      if (stage.commands.length === 0) return inherited;
      if (stage.commands.some(isKnownNonNodeCommand)) {
        return {
          status: "non-node",
          reason: "Dockerfile CMD/ENTRYPOINT is a known non-Node command",
        };
      }
      return {
        status: "unknown",
        reason: "Dockerfile base stage and command do not confirm Node",
      };
    }
    if (stage.commands.some(isKnownNonNodeCommand)) {
      return {
        status: "non-node",
        reason: "Dockerfile CMD/ENTRYPOINT is a known non-Node command",
      };
    }
    if (isKnownNonNodeImage(stage.from)
      && stage.commands.length === 0) {
      return {
        status: "non-node",
        reason: `Dockerfile final stage is based on ${stage.from}`,
      };
    }
    return {
      status: "unknown",
      reason: stage.from
        ? `Dockerfile final stage (${stage.from}) does not confirm Node`
        : "Dockerfile final stage does not confirm Node",
    };
  };
  return inspectStage(selected, new Set());
}

function unknownClassification(
  service: ComposeService, reason: string,
): NodeServiceClassification {
  return {
    status: "unknown",
    reason,
    warning:
      `Could not confirm service "${service.name}" runs Node ` +
      `(${reason}). Trying anyway: NODE_OPTIONS is harmless if ` +
      "it does not, but no inspector will answer.",
  };
}

// Classify a compose service for the inspector override. Build
// services are judged by their Dockerfile when its text is given:
// a service like `build: .` has neither image nor command in the
// compose file, and rejecting it was the bug. Unknown services
// are allowed with a warning; only positively non-Node services
// (postgres/nginx image, known non-Node command, non-Node final
// Dockerfile stage) are hard rejects.
export function classifyComposeService(
  service: ComposeService, dockerfileText?: string,
): NodeServiceClassification {
  if (isNodeCommand(service.command)
    || isNodeCommand(service.entrypoint)) {
    return { status: "node", reason: "compose command runs Node" };
  }
  if (isNodeImage(service.image)) {
    return {
      status: "node",
      reason: `compose image is ${service.image}`,
    };
  }
  if (service.build) {
    if (dockerfileText === undefined) {
      return unknownClassification(
        service, "its Dockerfile could not be read");
    }
    const fromDockerfile = classifyDockerfile(
      dockerfileText, service.build.target);
    return fromDockerfile.status === "unknown"
      ? unknownClassification(service, fromDockerfile.reason)
      : fromDockerfile;
  }
  if (isKnownNonNodeCommand(service.command)
    || isKnownNonNodeCommand(service.entrypoint)) {
    return {
      status: "non-node",
      reason: "compose command is a known non-Node command",
    };
  }
  if (isKnownNonNodeImage(service.image)) {
    return {
      status: "non-node",
      reason: `compose image is ${service.image}`,
    };
  }
  return unknownClassification(service,
    service.image
      ? `image ${service.image} does not confirm Node`
      : "no node image, command, or build was found");
}

// True only when Node is positively confirmed. Unknown services
// return false here but are still allowed by the host, with the
// warning from classifyComposeService.
export function isNodeService(
  service: ComposeService, dockerfileText?: string,
): boolean {
  return classifyComposeService(service, dockerfileText).status === "node";
}

// One NODE_OPTIONS token with its span in the original string,
// so flag rewriting never disturbs quoted values around it.
interface NodeOptionToken {
  text: string;
  start: number;
  end: number;
}

// Shell-like tokenization: quotes group, backslash escapes
// inside double quotes. --require "./--inspect-hook.js" is two
// tokens and the second is a value, never an inspect flag.
function nodeOptionTokens(existing: string): NodeOptionToken[] {
  const tokens: NodeOptionToken[] = [];
  let i = 0;
  while (i < existing.length) {
    while (i < existing.length && /\s/.test(existing[i])) i++;
    if (i >= existing.length) break;
    const start = i;
    let text = "";
    let quote = "";
    while (i < existing.length) {
      const ch = existing[i];
      if (quote) {
        if (ch === quote) quote = "";
        else if (ch === "\\" && quote === '"'
          && i + 1 < existing.length) {
          text += existing[++i];
        } else text += ch;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i++;
        continue;
      }
      if (/\s/.test(ch)) break;
      text += ch;
      i++;
    }
    tokens.push({ text, start, end: i });
  }
  return tokens;
}

// Flags whose value is the next token, so that value is never
// read as a flag itself.
const NODE_OPTION_VALUE_FLAGS = new Set([
  "--require", "-r", "--import", "--loader",
  "--experimental-loader", "--conditions", "-C", "--env-file",
  "--input-type", "--title", "--max-old-space-size",
  "--stack-trace-limit", "--trace-event-categories",
]);

export interface NodeOptionsInspect {
  // An enabling flag (--inspect / -brk / -wait) is present.
  enabled: boolean;
  // --inspect-brk / --inspect-wait: pauses until a debugger
  // attaches, so the attacher must release the initial pause.
  breakAtStart: boolean;
  host: string;
  // 0 means a random port was requested; only the process's
  // own stderr banner can name the real one.
  port: number;
  // --inspect-port without an enabling flag: the port the
  // user asked the inspector to use once enabled.
  inspectPortOnly: boolean;
}

function parseInspectValue(
  value: string | undefined,
): { host: string; port: number } {
  if (!value) return { host: "127.0.0.1", port: 9229 };
  const bracketed = value.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (bracketed) {
    return {
      host: bracketed[1],
      port: bracketed[2] ? Number(bracketed[2]) : 9229,
    };
  }
  const colon = value.lastIndexOf(":");
  if (colon > 0 && /^\d+$/.test(value.slice(colon + 1))) {
    return {
      host: value.slice(0, colon),
      port: Number(value.slice(colon + 1)),
    };
  }
  if (/^\d+$/.test(value)) {
    return { host: "127.0.0.1", port: Number(value) };
  }
  return { host: value, port: 9229 };
}

interface InspectFlagHit {
  token: NodeOptionToken;
  name: string;
  value?: string;
}

// Inspect-related flag tokens in order. Exact flag names only:
// --inspect-hook, --require ./--inspect-hook, and a quoted
// "--inspect" passed as a value are not inspector flags.
// Node applies these left to right, last one wins.
function inspectFlagHits(existing: string): InspectFlagHit[] {
  const tokens = nodeOptionTokens(existing);
  const hits: InspectFlagHit[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (NODE_OPTION_VALUE_FLAGS.has(token.text)) {
      i++; // skip its value token
      continue;
    }
    const flag = token.text.match(
      /^--(inspect|inspect-brk|inspect-wait|inspect-port|debug-port)(?:=(.*))?$/);
    if (flag) hits.push({ token, name: flag[1], value: flag[2] });
  }
  return hits;
}

// What inspector NODE_OPTIONS already asks for, if anything.
export function parseNodeOptionsInspect(
  existing: string | undefined,
): NodeOptionsInspect {
  const result: NodeOptionsInspect = {
    enabled: false, breakAtStart: false,
    host: "127.0.0.1", port: 9229, inspectPortOnly: false,
  };
  let inspectPort: { host: string; port: number } | undefined;
  for (const hit of inspectFlagHits(existing ?? "")) {
    if (hit.name === "inspect-port" || hit.name === "debug-port") {
      inspectPort = parseInspectValue(hit.value);
      if (result.enabled) {
        result.host = inspectPort.host;
        result.port = inspectPort.port;
      }
      continue;
    }
    const parsed = parseInspectValue(hit.value);
    result.enabled = true;
    result.breakAtStart = hit.name !== "inspect";
    result.host = parsed.host;
    result.port = parsed.port;
    inspectPort = undefined;
  }
  if (!result.enabled && inspectPort) {
    result.inspectPortOnly = true;
    result.host = inspectPort.host;
    result.port = inspectPort.port;
  }
  return result;
}

export interface ResolvedNodeOptionsInspect
  extends NodeOptionsInspect {
  nodeOptions: string;
  alreadyEnabled: boolean;
}

// Merge an inspector into existing NODE_OPTIONS, preserving
// whatever the user set: an existing --inspect/-brk/-wait (and
// its port) is respected exactly, an existing --inspect-port
// becomes the attach target, and only a plain absence gets
// the requested host:port appended. The returned host/port
// are where the inspector will actually listen.
export function resolveNodeOptionsInspect(
  existing: string | undefined,
  requestedPort: number,
  requestedHost = "127.0.0.1",
): ResolvedNodeOptionsInspect {
  const base = (existing ?? "").trim();
  const parsed = parseNodeOptionsInspect(base);
  if (parsed.enabled) {
    return { ...parsed, nodeOptions: base, alreadyEnabled: true };
  }
  const host = parsed.inspectPortOnly ? parsed.host : requestedHost;
  const port = parsed.inspectPortOnly ? parsed.port : requestedPort;
  const flag = `--inspect=${host}:${port}`;
  return {
    enabled: true,
    breakAtStart: false,
    host,
    port,
    inspectPortOnly: parsed.inspectPortOnly,
    nodeOptions: base ? `${base} ${flag}` : flag,
    alreadyEnabled: false,
  };
}

// Append an inspector flag to NODE_OPTIONS, preserving whatever
// the user already set and never duplicating --inspect. The
// flag argument names the requested host:port; an existing
// inspect flag or --inspect-port in the base wins over it.
export function appendNodeOptions(
  existing: string | undefined, inspectFlag: string,
): string {
  const requested = parseInspectValue(
    inspectFlag.replace(/^--inspect(?:-brk|-wait)?=?/, "") || undefined);
  return resolveNodeOptionsInspect(
    existing, requested.port, requested.host).nodeOptions;
}

// Rewrite the host (and a random port) of existing inspect
// flags in place, token by token: compose publishing forwards
// to the container address, so an inspector bound to the
// container's loopback only would never answer. The port the
// user chose is preserved.
function rewriteInspectHost(
  existing: string, host: string, fallbackPort: number,
): string {
  const hits = inspectFlagHits(existing);
  let out = existing;
  for (const hit of [...hits].reverse()) {
    const parsed = parseInspectValue(hit.value);
    const port = parsed.port === 0 ? fallbackPort : parsed.port;
    const replacement = `--${hit.name}=${host}:${port}`;
    out = out.slice(0, hit.token.start) + replacement
      + out.slice(hit.token.end);
  }
  return out;
}

// Service names YAML would read as a boolean/null/number when
// unquoted (true, on, 123) must stay quoted in the override,
// or compose sees a different service than the one named.
function composeServiceKey(name: string): string {
  const reserved = /^(?:true|false|null|yes|no|on|off|y|n|~)$/i;
  return /^[A-Za-z0-9_-]+$/.test(name) && !reserved.test(name)
    && !/^\d/.test(name)
    ? name : JSON.stringify(name);
}

// Temporary override compose content: publish the inspector on
// localhost and inject it through NODE_OPTIONS, so the service
// command (watch mode included) runs exactly as written. An
// existing NODE_OPTIONS is merged, never overwritten: its
// flags stay, its inspect port is the container port the
// published host port forwards to.
export function composeOverrideYaml(
  service: ComposeService, port = 9229,
): string {
  const name = composeServiceKey(service.name);
  const existing = (service.nodeOptions ?? "").trim();
  const parsed = parseNodeOptionsInspect(existing);
  let nodeOptions: string;
  let containerPort: number;
  if (parsed.enabled) {
    containerPort = parsed.port === 0 ? port : parsed.port;
    nodeOptions = rewriteInspectHost(existing, "0.0.0.0", port);
  } else {
    const resolved = resolveNodeOptionsInspect(
      existing, port, "0.0.0.0");
    nodeOptions = resolved.nodeOptions;
    containerPort = resolved.port === 0 ? port : resolved.port;
  }
  return [
    "# Generated by Codecelot Graph for live lighting.",
    "# Temporary override; your compose file is not modified.",
    "services:",
    `  ${name}:`,
    "    ports:",
    `      - "127.0.0.1:${port}:${containerPort}"`,
    "    environment:",
    `      NODE_OPTIONS: ${JSON.stringify(nodeOptions)}`,
    "",
  ].join("\n");
}

export interface PackageScript {
  name: string;
  command: string;
}

const PREFERRED_SCRIPTS = ["dev", "start", "server", "serve", "watch"];

// Scripts from package.json text, preferred live candidates first
// (dev/start/server/serve/watch), then the rest in file order.
export function detectPackageScripts(
  packageJsonText: string,
): PackageScript[] {
  let parsed: { scripts?: Record<string, unknown> };
  try {
    parsed = JSON.parse(packageJsonText) as typeof parsed;
  } catch {
    return [];
  }
  const scripts = Object.entries(parsed.scripts ?? {})
    .filter((entry): entry is [string, string] =>
      typeof entry[1] === "string")
    .map(([name, command]) => ({ name, command }));
  return scripts.sort((a, b) => {
    const rank = (script: PackageScript) => {
      const at = PREFERRED_SCRIPTS.indexOf(script.name);
      return at === -1 ? PREFERRED_SCRIPTS.length : at;
    };
    return rank(a) - rank(b);
  });
}

export type LiveRunSource = "auto" | "package" | "compose" | "command";

// Order the picker offers starting points in. Auto-detect puts a
// compose file first, then package scripts, then the plain
// command; an explicit source setting puts that source first and
// the host uses it directly when it can.
export function liveRunSourceOrder(options: {
  configured: string;
  hasCompose: boolean;
  hasPackageScripts: boolean;
}): Array<"compose" | "package" | "command"> {
  const available: Array<"compose" | "package" | "command"> = [];
  if (options.hasCompose) available.push("compose");
  if (options.hasPackageScripts) available.push("package");
  available.push("command");
  const configured = options.configured as LiveRunSource;
  if (configured !== "auto" && available.includes(configured)) {
    return [configured, ...available.filter((s) => s !== configured)];
  }
  return available;
}

// A script/service name that a CLI would read as a flag.
// Package script names reach npm as one argv entry and compose
// service names reach docker compose as a positional argument;
// a leading dash turns either into flag injection from a
// workspace file, so those names are refused plainly.
export function isFlagLikeLiveName(name: string): boolean {
  return name.startsWith("-");
}

// Exact configured-name lookup: a configured package script or
// compose service that does not exist is an error naming it
// and listing what does exist, never a silent substitute.
export function findConfiguredLiveEntry<T extends { name: string }>(
  entries: T[],
  configuredName: string,
): { entry: T } | { error: string } {
  const entry = entries.find((candidate) =>
    candidate.name === configuredName);
  if (entry) return { entry };
  return {
    error: entries.length
      ? `"${configuredName}" was not found (available: ` +
        `${entries.map((candidate) => candidate.name).join(", ")})`
      : `"${configuredName}" was not found (none available)`,
  };
}

// Environment for docker subprocesses. A snap/flatpak VS Code
// host rewrites HOME and can carry stale DOCKER_* values; the
// docker CLI then reads contexts/config from a tree Docker
// Desktop never wrote, and a pinned DOCKER_API_VERSION makes
// the daemon answer _ping with a 500 "check the server supports
// the requested API version". Anchor HOME to the passwd home
// and drop the version/TLS pins; DOCKER_HOST/CONTEXT survive
// unless they point inside the snap/flatpak sandbox tree.
export function dockerSubprocessEnv(
  env: Record<string, string | undefined>,
  passwdHome?: string,
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  const sandboxPath = /\/(?:snap\/code|\.var\/app)\//;
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (["DOCKER_API_VERSION", "COMPOSE_API_VERSION",
      "DOCKER_TLS", "DOCKER_TLS_VERIFY"].includes(name)) continue;
    if ((name === "DOCKER_HOST" || name === "DOCKER_CONTEXT"
      || name === "DOCKER_CONFIG" || name === "DOCKER_CERT_PATH")
      && sandboxPath.test(value)) continue;
    cleaned[name] = value;
  }
  if (passwdHome && (!cleaned.HOME || sandboxPath.test(cleaned.HOME))) {
    cleaned.HOME = passwdHome;
  }
  return cleaned;
}

// Daemon-side failure shapes: the CLI reached a socket but the
// daemon refused or never answered. Distinct from compose-file
// or service errors, which name the file/service instead.
export function isDockerDaemonFailure(output: string): boolean {
  return /500 Internal Server Error|_ping|requested API version|Cannot connect to the Docker daemon|docker daemon (?:is )?not running|error during connect/i
    .test(output);
}

// Plain guidance for a daemon failure: nothing in the compose
// file or override fixes a wedged daemon, so say what does.
export function dockerDaemonGuidance(output: string): string {
  const first = output.split("\n").find((line) => line.trim()) ?? "";
  return "the Docker daemon itself refused the request" +
    (first ? ` (${first.trim().slice(0, 200)})` : "") +
    ". This is a Docker Desktop/daemon state problem, not your " +
    "compose file: restart Docker Desktop (or the docker " +
    "service), wait until `docker ps` answers in a terminal, " +
    "then Start live again. A container left in Created state " +
    "never started and serves nothing on its ports.";
}
